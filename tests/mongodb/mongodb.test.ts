// The platform suite: this store against a real MongoDB server started for the run (mongod on PATH, or the binary the
// MONGOD variable names), with the driver this folder's package-lock.json pins. Prepare it with `npm ci` in this folder.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MongoClient, ObjectId } from "mongodb";
import * as m from "../../implementation/server/index.ts";
import { carriesOver, classBehaviours, code, driverAnswers, sourceQueries, subsetLimits } from "../behaviours.ts";

// The component imports mongodb from its own folder; in an application that finds the application's copy, here this
// folder's.
registerHooks({
  resolve: (specifier, context, nextResolve) => nextResolve(specifier, specifier === "mongodb" ? { ...context, parentURL: import.meta.url } : context),
});

let server: ChildProcess | undefined;
let folder = "";
let uri = "";
let direct: MongoClient;
let databases = 0;
// Every store a test opens is closed when the test ends, passed or failed: an open client would keep the run alive.
const opened: m.Records[] = [];
const open = async (database = `check-${++databases}`) => {
  const records = await m.openRecords({ env: { MONGODB_URI: uri }, settings: { database } });
  opened.push(records);
  return records;
};
afterEach(async () => {
  for (const records of opened.splice(0)) await records.close();
});
const clients = () => (globalThis as unknown as Record<symbol, Map<unknown, { opened: number }>>)[Symbol.for("clodhub.mongodb-records")];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

before(async () => {
  folder = mkdtempSync(join(tmpdir(), "mongodb-records-"));
  const port = await freePort();
  const started = spawn(process.env.MONGOD ?? "mongod", ["--dbpath", folder, "--port", String(port), "--bind_ip", "127.0.0.1", "--nounixsocket",
    "--logpath", join(folder, "mongod.log"), "--quiet", "--wiredTigerCacheSizeGB", "0.25", "--setParameter", "ttlMonitorSleepSecs=1"], { stdio: "ignore" });
  server = started;
  process.on("exit", () => started.kill("SIGKILL"));
  const stopped = new Promise<never>((_, reject) => {
    started.once("error", reject);
    started.once("exit", (status) => reject(new Error(`mongod stopped (${status}); its log is ${join(folder, "mongod.log")}`)));
  });
  uri = `mongodb://127.0.0.1:${port}/?serverSelectionTimeoutMS=5000`;
  const deadline = Date.now() + 60_000;
  for (;;) {
    const client = new MongoClient(`mongodb://127.0.0.1:${port}/?serverSelectionTimeoutMS=1000`);
    try {
      await Promise.race([client.connect(), stopped]);
      direct = client;
      break;
    } catch (error) {
      await client.close().catch(() => undefined);
      if (started.exitCode !== null || Date.now() > deadline) throw error;
      await delay(200);
    }
  }
});

after(async () => {
  await direct?.close();
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await once(server, "exit");
  }
  if (folder) rmSync(folder, { recursive: true, force: true });
});

test("the records class's behaviours against MongoDB, opened with the connection string", async () => {
  await classBehaviours(m, () => open());
});

test("the subset's limits against MongoDB", async () => {
  await subsetLimits(() => open());
});

test("the source's queries against MongoDB", async () => {
  await sourceQueries(m, () => open());
});

test("a memory-records export imports into MongoDB unchanged, and back", async () => {
  await carriesOver(() => open(), () => new Date());
});

test("MongoDB answers what the records class's driver stand-in answers: $setOnInsert, dropIndex and a refused changed index", async () => {
  await driverAnswers(direct.db("driver-answers"));
});

test("ids are stored as text and dates as dates, upserts too; MongoDB inserts the _id a filter fixes", async () => {
  const records = await open("stored-types");
  const settings = records.collection("settings");
  const updatedAt = new Date("2026-05-01T09:00:00Z");
  const made = await settings.updateOne({ kind: "schedule" }, { $set: { value: "regular", updatedAt } }, { upsert: true });
  assert.match(String(made.upsertedId), /^[0-9a-f]{24}$/);
  const schedule = await settings.findOne({ _id: made.upsertedId as string });
  assert.deepEqual(schedule, { _id: made.upsertedId, kind: "schedule", value: "regular", updatedAt });
  // MongoDB writes an upsert's $set fields in name order; _id stays first.
  assert.equal(Object.keys(schedule ?? {})[0], "_id");
  const claimed = await settings.findOneAndUpdate({ kind: "claim" }, { $inc: { count: 1 } }, { upsert: true, returnDocument: "after" });
  assert.match(String(claimed?._id), /^[0-9a-f]{24}$/);
  const fixed: Array<[Record<string, unknown>, string]> = [[{ _id: "activeSchedule" }, "activeSchedule"], [{ _id: { $in: ["in-1"] } }, "in-1"],
    [{ $or: [{ _id: "or-1" }] }, "or-1"], [{ $and: [{ _id: "and-1" }, { kind: "k" }] }, "and-1"], [{ _id: { $eq: "eq-1" }, kind: "k" }, "eq-1"]];
  for (const [filter, id] of fixed) assert.equal((await settings.updateOne(filter, { $set: { value: "quiet" } }, { upsert: true })).upsertedId, id);
  assert.match(String((await settings.updateOne({ _id: { $in: ["two-1", "two-2"] } }, { $set: { value: "x" } }, { upsert: true })).upsertedId), /^[0-9a-f]{24}$/);
  await settings.insertOne({ kind: "plain", at: new Date("2026-05-01T10:00:00Z") });
  const raw = direct.db("stored-types").collection("settings");
  const total = await raw.countDocuments({});
  assert.equal(total, 9);
  assert.equal(await raw.countDocuments({ _id: { $type: "string" } }), total);
  assert.equal(await raw.countDocuments({ at: { $type: "date" } }), 1);
  assert.equal(await raw.countDocuments({ updatedAt: { $type: "date" } }), 1);
  await records.close();
});

test("an expiring index has MongoDB remove documents once their date is older (its monitor runs every second here)", async () => {
  const records = await open();
  const sessions = records.collection("inscriptionSessions");
  await sessions.createIndexes([{ key: { createdAt: 1 }, expireAfterSeconds: 900 }]);
  await sessions.insertOne({ _id: "old", createdAt: new Date(Date.now() - 3600_000) });
  await sessions.insertOne({ _id: "new", createdAt: new Date() });
  const deadline = Date.now() + 60_000;
  while ((await sessions.countDocuments({})) > 1 && Date.now() < deadline) await delay(250);
  assert.deepEqual((await sessions.find({})).map((doc) => doc._id), ["new"]);
  await records.close();
});

test("an index with the same key and other options replaces the old one; one that cannot be built leaves the old one", async () => {
  const records = await open("index-replacement");
  const cards = records.collection("giftCards");
  await cards.createIndexes([{ key: { code: 1 }, unique: true }, { key: { createdAt: 1 }, expireAfterSeconds: 900 }]);
  await cards.createIndexes([{ key: { code: 1 }, unique: true }]);
  await cards.createIndexes([{ key: { code: 1 } }, { key: { createdAt: 1 }, expireAfterSeconds: 1800 }, { key: { email: 1 } }]);
  assert.deepEqual(await cards.listIndexes(), [{ key: { code: 1 } }, { key: { createdAt: 1 }, expireAfterSeconds: 1800 }, { key: { email: 1 } }]);
  await cards.insertOne({ code: "AAAA-BBBB-CCCC" });
  await cards.insertOne({ code: "AAAA-BBBB-CCCC" });
  await code(cards.createIndexes([{ key: { code: 1 }, unique: true }]), "duplicate-key");
  assert.deepEqual(await cards.listIndexes(), [{ key: { createdAt: 1 }, expireAfterSeconds: 1800 }, { key: { email: 1 } }, { key: { code: 1 } }]);
  // An index another program made under its own name counts as the same index.
  await direct.db("index-replacement").collection("giftCards").createIndex({ email: 1, createdAt: -1 }, { name: "by-email" });
  await cards.createIndexes([{ key: { email: 1, createdAt: -1 } }]);
  assert.equal((await cards.listIndexes()).length, 4);
  await records.close();
});

test("importAll writes all or nothing against MongoDB's unique indexes", async () => {
  const records = await open();
  const cards = records.collection("giftCards");
  await cards.createIndexes([{ key: { code: 1 }, unique: true }]);
  await cards.insertOne({ _id: "old", code: "AAAA-BBBB-CCCC" });
  const lines = [
    '{"collection":"promotions","index":{"key":{"active":1}}}',
    '{"collection":"promotions","document":{"_id":"p1","active":true}}',
    '{"collection":"giftCards","index":{"key":{"email":1},"sparse":true}}',
    '{"collection":"giftCards","document":{"_id":"g1","code":"DDDD-EEEE-FFFF"}}',
    '{"collection":"giftCards","document":{"_id":"g2","code":"AAAA-BBBB-CCCC"}}',
  ];
  await code(records.importAll(lines.join("\n")), "duplicate-key");
  assert.deepEqual((await cards.find({})).map((doc) => doc._id), ["old"]);
  assert.deepEqual(await cards.listIndexes(), [{ key: { code: 1 }, unique: true }]);
  assert.equal(await records.collection("promotions").countDocuments({}), 0);
  assert.deepEqual(await records.collection("promotions").listIndexes(), []);
  await records.close();
});

test("a database the source wrote, with ObjectId ids, exports with text ids that import into a new database", async () => {
  const id = new ObjectId();
  const promotionId = new ObjectId();
  await direct.db("source-data").collection("vouchers").insertOne({ _id: id, code: "AAAA-BBBB-CCCC", promotionId, issuedAt: new Date("2026-01-10T10:00:00Z") });
  const source = await open("source-data");
  const exported = await source.exportAll();
  assert.deepEqual(exported.trim().split("\n").map((line) => JSON.parse(line)), [{ collection: "vouchers",
    document: { _id: id.toHexString(), code: "AAAA-BBBB-CCCC", promotionId: promotionId.toHexString(), issuedAt: { $date: "2026-01-10T10:00:00.000Z" } } }]);
  const target = await open();
  assert.deepEqual(await target.importAll(exported), { collections: 1, records: 1 });
  assert.equal((await target.collection("vouchers").findOne({ promotionId: promotionId.toHexString() }))?._id, id.toHexString());
  await source.close();
  await target.close();
});

test("the connection: one client per connection string until the last close; not-configured and unavailable", async () => {
  assert.equal(clients().has(uri), false);
  const first = await open();
  const second = await open();
  assert.equal(clients().size, 1);
  assert.equal(clients().get(uri)?.opened, 2);
  await first.close();
  assert.equal(await second.collection("services").countDocuments({}), 0);
  await second.close();
  assert.equal(clients().has(uri), false);
  await code(m.openRecords({ env: {}, settings: { database: "unused" } }), "not-configured");
  await code(m.openRecords({ env: { MONGODB_URI: "notmongo://127.0.0.1" }, settings: { database: "unused" } }), "not-configured");
  await code(m.openRecords({ env: { MONGODB_URI: "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=300" }, settings: { database: "unused" } }), "unavailable");
  assert.equal(clients().size, 0);
});
