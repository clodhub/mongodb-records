import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import test from "node:test";
import * as m from "../implementation/server/index.ts";
import { DEFAULT_SETTINGS, installedSettings, openRecords, settingsFrom } from "../implementation/server/index.ts";
import { openShop } from "../examples/consumer.ts";
import { carriesOver, classBehaviours, code, driverAnswers, sourceQueries, subsetLimits } from "./behaviours.ts";
import { createDriver } from "./fixtures/driver.mjs";
import { importRendered, placeholders } from "./render.ts";

// The mongodb package the component imports is tests/fixtures/fake-mongodb.mjs, over the records class's driver stand-in.
const fakeDriver = new URL("./fixtures/fake-mongodb.mjs", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, nextResolve) => (specifier === "mongodb" ? { url: fakeDriver, shortCircuit: true } : nextResolve(specifier, context)),
});
const fake = await import(fakeDriver);

const template = new URL("../implementation/server/settings.ts", import.meta.url);
let databases = 0;
const database = () => `check-${++databases}`;
const standIn = (now?: () => Date) => openRecords({ env: {}, driver: createDriver({ now }), settings: { database: database() } });
const serverError = (number: number, message = "refused") => Object.assign(new Error(message), { name: "MongoServerError", code: number });

test("the settings template names only declared plain settings and renders to the defaults", async () => {
  assert.deepEqual(placeholders(template).sort(), ["database", "uriVariable"]);
  // The defaults declared in authoring/spec.json collect.
  const rendered = await importRendered<{ rawSettings: Record<string, string> }>(template, { database: "shop", uriVariable: "MONGODB_URI" });
  assert.deepEqual(rendered.rawSettings, { database: "shop", uriVariable: "MONGODB_URI" });
  assert.deepEqual(settingsFrom(rendered.rawSettings), DEFAULT_SETTINGS);
  assert.deepEqual(installedSettings(), DEFAULT_SETTINGS);
  assert.deepEqual(settingsFrom({ database: "example-shop", uriVariable: "SHOP_DATABASE_URI" }), { database: "example-shop", uriVariable: "SHOP_DATABASE_URI" });
  assert.throws(() => settingsFrom({ database: "Bad Name" }), RangeError);
  assert.throws(() => settingsFrom({ uriVariable: "mongodb_uri" }), RangeError);
});

test("the records class's behaviours over its driver stand-in", async () => {
  await classBehaviours(m, () => standIn());
});

test("expiring indexes reach the driver: the stand-in removes documents by its own clock", async () => {
  let clock = Date.parse("2026-03-02T10:00:00.000Z");
  const now = () => new Date(clock);
  const records = await standIn(now);
  const sessions = records.collection("inscriptionSessions");
  await sessions.createIndexes([{ key: { createdAt: 1 }, expireAfterSeconds: 60 }]);
  await sessions.insertOne({ _id: "old", createdAt: now() });
  clock += 30 * 1000;
  await sessions.insertOne({ _id: "new", createdAt: now() });
  assert.equal(await sessions.countDocuments({}), 2);
  clock += 31 * 1000;
  assert.deepEqual((await sessions.find({})).map((doc) => doc._id), ["new"]);
  await records.close();
});

test("the subset's limits are kept before anything reaches the driver", async () => {
  await subsetLimits(() => standIn());
});

test("the source's queries give the same answers", async () => {
  await sourceQueries(m, () => standIn());
});

test("a memory-records export imports unchanged, and this store's export imports back into memory-records", async () => {
  const now = () => new Date("2026-05-04T09:00:00.000Z");
  await carriesOver(() => openRecords({ driver: createDriver({ now }), settings: { database: database() } }), now);
});

test("what reaches the driver: a text _id first on a copy, and filters and updates in the form MongoDB applies as the class does", async () => {
  const driver = createDriver();
  const records = await openRecords({ driver, settings: { database: database() } });
  const items = records.collection("services");
  const input = { name: "Example service 2", minutes: 60, gone: undefined };
  const { insertedId } = await items.insertOne(input);
  const sent = driver.calls.at(-1);
  assert.equal(sent.operation, "insertOne");
  assert.deepEqual(Object.keys(sent.args[0]), ["_id", "name", "minutes"]);
  assert.equal(sent.args[0]._id, insertedId);
  assert.notEqual(sent.args[0], input);
  assert.deepEqual(input, { name: "Example service 2", minutes: 60, gone: undefined });
  await items.find({ price: { $gte: null }, minutes: { $gt: 30, $lte: 60 } }, { sort: { minutes: -1 }, limit: 0, projection: {} });
  assert.deepEqual(driver.calls.at(-1).args, [{ price: { $in: [] }, minutes: { $gt: 30, $lte: 60 } }, { sort: { minutes: -1 } }]);
  await items.findOne({ _id: insertedId }, { limit: 5, skip: 0 });
  assert.deepEqual(driver.calls.at(-1).args, [{ _id: insertedId }, {}]);
  await items.updateOne({ _id: insertedId }, { $set: { minutes: 45, note: undefined } });
  assert.deepEqual(driver.calls.at(-1).args, [{ _id: insertedId }, { $set: { minutes: 45 }, $unset: { note: "" } }, {}]);
  await items.findOneAndUpdate({ _id: insertedId }, { $inc: { sold: 1 } });
  assert.deepEqual(driver.calls.at(-1).args, [{ _id: insertedId }, { $inc: { sold: 1 } }, { returnDocument: "before" }]);
  await items.createIndexes([{ key: { name: 1 }, unique: false, sparse: false }, { key: { at: 1 }, expireAfterSeconds: 900 }]);
  assert.deepEqual(driver.calls.at(-1).args, [[{ key: { name: 1 } }, { key: { at: 1 }, expireAfterSeconds: 900 }]]);
  const before = driver.calls.length;
  await code(items.find({ name: { $regex: "Item" } }), "invalid-filter");
  await code(items.updateOne({ _id: insertedId }, { $push: { tags: "x" } } as never), "invalid-update");
  await code(items.insertOne({ $where: "1" }), "invalid-document");
  assert.equal(driver.calls.length, before);
  await records.close();
});

// A client that records what it is sent and answers as MongoDB would for an upsert.
function recordingClient() {
  const sent: Array<{ operation: string; args: any[] }> = [];
  const collection = {
    async updateOne(...args: any[]) {
      sent.push({ operation: "updateOne", args });
      return { matchedCount: 0, modifiedCount: 0, upsertedId: args[2].upsert ? (args[1].$setOnInsert?._id ?? "from-filter") : null };
    },
    async findOneAndUpdate(...args: any[]) {
      sent.push({ operation: "findOneAndUpdate", args });
      return null;
    },
  };
  return { sent, client: { db: () => ({ collection: () => collection }), close: async () => {} } };
}

test("an upsert whose filter fixes no _id sends a text one for MongoDB to insert; one whose filter fixes it sends none", async () => {
  const { sent, client } = recordingClient();
  const records = await openRecords({ driver: client, settings: { database: database() } });
  const settings = records.collection("settings");
  const made = await settings.updateOne({ kind: "schedule" }, { $set: { value: "regular" } }, { upsert: true });
  assert.match(String(made.upsertedId), /^[0-9a-f]{24}$/);
  assert.deepEqual(sent.at(-1)?.args, [{ kind: "schedule" }, { $set: { value: "regular" }, $setOnInsert: { _id: made.upsertedId } }, { upsert: true }]);
  await settings.findOneAndUpdate({ kind: "claim" }, { $inc: { count: 1 } }, { upsert: true, returnDocument: "after" });
  assert.match(sent.at(-1)?.args[1].$setOnInsert._id, /^[0-9a-f]{24}$/);
  assert.deepEqual(sent.at(-1)?.args[2], { returnDocument: "after", upsert: true });
  // MongoDB inserts the _id these filters fix; a $setOnInsert of another would be refused as a change of _id.
  for (const filter of [{ _id: "activeSchedule" }, { _id: { $eq: "a" } }, { _id: { $in: ["b"] } }, { $and: [{ _id: "c" }, { kind: "x" }] }, { $or: [{ _id: "d" }] }]) {
    await settings.updateOne(filter, { $set: { value: "regular" } }, { upsert: true });
    assert.equal(Object.hasOwn(sent.at(-1)?.args[1], "$setOnInsert"), false, JSON.stringify(filter));
  }
  await settings.updateOne({ kind: "named" }, { $set: { _id: "named" } }, { upsert: true });
  assert.equal(Object.hasOwn(sent.at(-1)?.args[1], "$setOnInsert"), false);
  // Two possible ids fix none; without upsert nothing is added.
  await settings.updateOne({ _id: { $in: ["e", "f"] } }, { $set: { value: "regular" } }, { upsert: true });
  assert.match(sent.at(-1)?.args[1].$setOnInsert._id, /^[0-9a-f]{24}$/);
  await settings.updateOne({ kind: "schedule" }, { $set: { value: "quiet" } });
  assert.deepEqual(sent.at(-1)?.args, [{ kind: "schedule" }, { $set: { value: "quiet" } }, {}]);
  await code(settings.updateOne({ _id: 5 } as never, { $set: { value: "regular" } }, { upsert: true }), "invalid-document");
  await records.close();
});

// A client whose every operation fails with `failure`.
function failingClient(failure: unknown) {
  const fail = async () => {
    throw failure;
  };
  const cursor = { toArray: fail };
  const collection = { insertOne: fail, insertMany: fail, findOne: fail, find: () => cursor, countDocuments: fail, updateOne: fail, updateMany: fail,
    findOneAndUpdate: fail, deleteOne: fail, deleteMany: fail, createIndexes: fail, listIndexes: () => cursor, dropIndex: fail };
  return { db: () => ({ collection: () => collection, listCollections: () => cursor }), close: async () => {} };
}

test("driver errors become records errors", async () => {
  type Run = (items: m.Collection) => Promise<unknown>;
  const cases: Array<[unknown, Run, string]> = [
    [serverError(11000, "E11000 duplicate key error"), (items) => items.insertOne({ code: "A" }), "duplicate-key"],
    [serverError(11000), (items) => items.updateOne({ _id: "a" }, { $set: { code: "A" } }), "duplicate-key"],
    [serverError(66, "would modify the immutable field '_id'"), (items) => items.updateOne({ _id: "a" }, { $set: { _id: "b" } }), "invalid-update"],
    [serverError(28, "Cannot create field"), (items) => items.updateMany({}, { $set: { "status.note": 1 } }), "invalid-update"],
    [serverError(14, "Cannot apply $inc to a value of non-numeric type"), (items) => items.findOneAndUpdate({ _id: "a" }, { $inc: { name: 1 } }), "invalid-update"],
    [serverError(10334, "Resulting document after update is larger than 16777216"), (items) => items.updateOne({ _id: "a" }, { $set: { a: "x" } }), "invalid-update"],
    [serverError(15, "BSONObj exceeds maximum nested object depth"), (items) => items.insertOne({ a: 1 }), "invalid-document"],
    [Object.assign(new RangeError('The value of "offset" is out of range'), { code: "ERR_OUT_OF_RANGE" }), (items) => items.insertOne({ a: "x" }), "invalid-document"],
    [serverError(67, "TTL indexes are single-field indexes"), (items) => items.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 1 }]), "invalid-filter"],
    [serverError(2, "BadValue"), (items) => items.find({}), "invalid-filter"],
    [Object.assign(new Error("connection closed"), { name: "MongoNetworkError" }), (items) => items.countDocuments({}), "unavailable"],
    [Object.assign(new Error("Server selection timed out"), { name: "MongoServerSelectionError" }), (items) => items.deleteOne({ _id: "a" }), "unavailable"],
    [serverError(13, "not authorized"), (items) => items.findOne({}), "unavailable"],
    [serverError(13, "not authorized"), (items) => items.listIndexes(), "unavailable"],
  ];
  for (const [failure, run, expected] of cases) {
    const records = await openRecords({ driver: failingClient(failure), settings: { database: database() } });
    await code(run(records.collection("items")), expected);
    await records.close();
  }
  const records = await openRecords({ driver: failingClient(serverError(13, "not authorized")), settings: { database: database() } });
  await code(records.exportAll(), "unavailable");
  await code(records.importAll('{"collection":"items","document":{"_id":"a"}}\n'), "unavailable");
  await records.close();
});

// A collection that keeps indexes as MongoDB does: named <field>_<direction>, a second index with the same name and other
// options refused (code 86), and a unique one refused while `taken` is set (code 11000).
function indexingClient() {
  const indexes: Array<Record<string, any>> = [{ v: 2, key: { _id: 1 }, name: "_id_" }];
  const state = { taken: false, drops: 0 };
  const nameOf = (key: object) => Object.entries(key).map(([field, direction]) => `${field}_${direction}`).join("_");
  const options = (index: Record<string, any>) => JSON.stringify([Boolean(index.unique), Boolean(index.sparse), index.expireAfterSeconds ?? null]);
  const collection = {
    async createIndexes(specs: Array<Record<string, any>>) {
      for (const spec of specs) {
        const existing = indexes.find((index) => index.name === nameOf(spec.key));
        if (existing && options(existing) !== options(spec)) throw serverError(86, "An existing index has the same name as the requested index");
      }
      for (const spec of specs) {
        if (spec.unique && state.taken) throw serverError(11000, "E11000 duplicate key error");
        if (!indexes.some((index) => index.name === nameOf(spec.key))) indexes.push({ v: 2, ...spec, name: nameOf(spec.key) });
      }
      return specs.map((spec) => nameOf(spec.key));
    },
    listIndexes: () => ({ toArray: async () => structuredClone(indexes) }),
    async dropIndex(name: string) {
      state.drops++;
      indexes.splice(indexes.findIndex((index) => index.name === name), 1);
    },
  };
  return { state, client: { db: () => ({ collection: () => collection }), close: async () => {} } };
}

test("an index with the same key and other options replaces the old one, which stays when the new one cannot be built", async () => {
  const { state, client } = indexingClient();
  const records = await openRecords({ driver: client, settings: { database: database() } });
  const cards = records.collection("giftCards");
  await cards.createIndexes([{ key: { code: 1 }, unique: true }, { key: { createdAt: 1 }, expireAfterSeconds: 900 }]);
  await cards.createIndexes([{ key: { code: 1 }, unique: true }]);
  assert.equal(state.drops, 0);
  await cards.createIndexes([{ key: { code: 1 } }, { key: { createdAt: 1 }, expireAfterSeconds: 1800 }, { key: { email: 1 } }]);
  assert.deepEqual(await cards.listIndexes(), [{ key: { code: 1 } }, { key: { createdAt: 1 }, expireAfterSeconds: 1800 }, { key: { email: 1 } }]);
  state.taken = true;
  await code(cards.createIndexes([{ key: { code: 1 }, unique: true }]), "duplicate-key");
  assert.deepEqual(await cards.listIndexes(), [{ key: { createdAt: 1 }, expireAfterSeconds: 1800 }, { key: { email: 1 } }, { key: { code: 1 } }]);
  await records.close();
});

test("the class's driver stand-in answers as MongoDB 8.2 does: $setOnInsert, dropIndex and a refused changed index", async () => {
  await driverAnswers(createDriver().db("stand-in"));
});

test("importAll checks every line before it writes any", async () => {
  const records = await standIn();
  const cards = records.collection("giftCards");
  const good = ['{"collection":"giftCards","index":{"key":{"code":1},"unique":true}}',
    '{"collection":"giftCards","document":{"_id":"g1","code":"AAAA-BBBB-CCCC","issuedAt":{"$date":"2026-05-01T10:00:00.000Z"}}}'];
  for (const bad of ['{"collection":"giftCards","document":{"_id":"g2","$bad":1}}', '{"collection":"giftCards","document":{"code":"no id"}}',
    '{"collection":"gift cards","document":{"_id":"g3"}}', '{"collection":"giftCards","index":{"key":{"code":2}}}',
    '{"collection":"giftCards","document":{"_id":"g4","at":{"$date":"not a date"}}}', "not json"]) {
    await code(records.importAll([...good, bad].join("\n")), "invalid-document");
  }
  await code(records.importAll([...good, good[1]].join("\n")), "duplicate-key");
  assert.equal(await cards.countDocuments({}), 0);
  assert.deepEqual(await cards.listIndexes(), []);
  assert.deepEqual(await records.importAll(good.join("\n")), { collections: 1, records: 1 });
  assert.ok(((await cards.findOne({ _id: "g1" })) as { issuedAt: unknown }).issuedAt instanceof Date);
  await records.close();
});

test("an import that meets a unique key already taken removes what it wrote", async () => {
  const records = await standIn();
  const cards = records.collection("giftCards");
  await cards.createIndexes([{ key: { code: 1 }, unique: true }]);
  await cards.insertOne({ _id: "old", code: "AAAA-BBBB-CCCC" });
  const lines = ['{"collection":"promotions","document":{"_id":"p1","active":true}}',
    '{"collection":"giftCards","document":{"_id":"g1","code":"DDDD-EEEE-FFFF"}}',
    '{"collection":"giftCards","document":{"_id":"g2","code":"AAAA-BBBB-CCCC"}}'];
  await code(records.importAll(lines.join("\n")), "duplicate-key");
  assert.deepEqual((await cards.find({})).map((doc) => doc._id), ["old"]);
  assert.equal(await records.collection("promotions").countDocuments({}), 0);
  await records.close();
});

test("openRecords connects with the connection string in the variable uriVariable names, one client per string until the last close", async () => {
  const env = { SHOP_DATABASE_URI: "mongodb://db.example.com:27017/" };
  const settings = { database: database(), uriVariable: "SHOP_DATABASE_URI" };
  const before = fake.clients.length;
  const first = await openRecords({ env, settings });
  const second = await openRecords({ env, settings });
  assert.equal(fake.clients.length, before + 1);
  const client = fake.clients.at(-1);
  assert.equal(client.uri, env.SHOP_DATABASE_URI);
  assert.equal(client.options.ignoreUndefined, true);
  assert.equal(client.connects, 1);
  await first.collection("services").insertOne({ _id: "example-service-1", price: 6000 });
  assert.equal(await second.collection("services").countDocuments({}), 1);
  const other = await openRecords({ env, settings: { ...settings, database: database() } });
  assert.equal(fake.clients.length, before + 1);
  assert.equal(await other.collection("services").countDocuments({}), 0);
  await first.close();
  await first.close();
  assert.equal(client.closes, 0);
  await second.close();
  await other.close();
  assert.equal(client.closes, 1);
  const again = await openRecords({ env, settings });
  assert.equal(fake.clients.length, before + 2);
  await again.close();
  // Without env, the server's environment.
  process.env.MONGODB_RECORDS_CHECK_URI = "mongodb://db.example.com/";
  try {
    const fromProcess = await openRecords({ settings: { database: database(), uriVariable: "MONGODB_RECORDS_CHECK_URI" } });
    assert.equal(fake.clients.at(-1).uri, "mongodb://db.example.com/");
    await fromProcess.close();
  } finally {
    delete process.env.MONGODB_RECORDS_CHECK_URI;
  }
});

test("a missing or unreadable connection string is not-configured, an unreachable server unavailable, and the next open tries again", async () => {
  const settings = { database: database() };
  const before = fake.clients.length;
  await code(openRecords({ env: {}, settings }), "not-configured");
  await code(openRecords({ env: { MONGODB_URI: "  " }, settings }), "not-configured");
  await code(openRecords({ env: { MONGODB_URI: "postgres://db.example.com/shop" }, settings }), "not-configured");
  assert.equal(fake.clients.length, before);
  const env = { MONGODB_URI: "mongodb://unreachable.example.com/" };
  await code(openRecords({ env, settings }), "unavailable");
  await code(openRecords({ env, settings }), "unavailable");
  assert.equal(fake.clients.length, before + 2);
  assert.ok(fake.clients.slice(before).every((client: { closes: number }) => client.closes === 1));
  await code(openRecords({ driver: {}, settings }), "not-configured");
});

test("without the mongodb package installed, opening is not-configured", () => {
  const entry = new URL("../implementation/server/index.ts", import.meta.url).href;
  const script = `const m = await import(${JSON.stringify(entry)});
try { await m.openRecords({ env: { MONGODB_URI: "mongodb://127.0.0.1:9/" } }); console.log("opened"); } catch (error) { console.log(error.code); }`;
  const hook = new URL("./fixtures/without-mongodb.mjs", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--import", hook, "--input-type=module", "--eval", script], { encoding: "utf8" });
  assert.equal(result.stdout.trim(), "not-configured", result.stderr);
});

test("the example opens a store and counts what it holds", async () => {
  assert.equal(await openShop(createDriver()), 1);
});
