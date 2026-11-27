// Behaviours run against this store twice: over the records class's driver stand-in (tests/web.test.ts) and over a real
// MongoDB (tests/mongodb/mongodb.test.ts). `open` gives a store on a database of its own each time it is called.
import assert from "node:assert/strict";
import type { Doc, IndexSpec, Records } from "../implementation/server/index.ts";
import { createStore } from "./fixtures/records.ts";

type Entry = typeof import("../implementation/server/index.ts");
type Open = () => Promise<Records>;

export async function code(promise: Promise<unknown>, expected: string): Promise<void> {
  await assert.rejects(promise, (error: { code?: string }) => {
    assert.equal(error.code, expected, String(error));
    return true;
  });
}

// The class fixes no order for documents without a sort, for indexes, or for the lines of an export within a collection.
const byId = (docs: Doc[]) => [...docs].sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
const byKey = (indexes: IndexSpec[]) => [...indexes].sort((a, b) => (JSON.stringify(a.key) < JSON.stringify(b.key) ? -1 : 1));
const exportedLines = (text: string) => text.trim().split("\n").map((line) => JSON.parse(line))
  .map((line) => [`${line.collection} ${line.index ? `0 ${JSON.stringify(line.index.key)}` : `1 ${line.document._id}`}`, line] as const)
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, line]) => line);

// A small shop kept by memory-records' engine (tests/fixtures/records.ts is a byte copy of it).
async function memoryShop(now: () => Date) {
  const clock = now().getTime();
  const memory = createStore({ now });
  const services = memory.collection("services");
  await services.createIndexes([{ key: { slug: 1 }, unique: true }]);
  await services.insertOne({ slug: "relaxing-massage", name: { en: "Relaxing Massage", es: "Masaje relajante" }, options: [{ minutes: 45, price: 6000 }, { minutes: 60, price: 7000 }] });
  await services.insertOne({ slug: "deep-facial", name: { en: "Deep Facial", es: "Limpieza facial" }, options: [{ minutes: 60, price: 9500 }] });
  const reservations = memory.collection("reservations");
  await reservations.createIndexes([{ key: { date: 1, time: 1 } }, { key: { checkoutId: 1 }, sparse: true }]);
  await reservations.insertOne({ itemSlug: "deep-facial", date: "2026-05-12", time: "10:00", status: "confirmed", clientEmail: "hello@example.com",
    createdAt: new Date(clock - 86_400_000) });
  const cards = memory.collection("giftCards");
  await cards.createIndexes([{ key: { code: 1 }, unique: true }]);
  await cards.insertOne({ _id: "card-1", code: "AAAA-BBBB-CCCC", amount: 6000, currency: "EUR", redeemedAt: null, expiresAt: new Date(clock + 365 * 86_400_000) });
  const sessions = memory.collection("inscriptionSessions");
  await sessions.createIndexes([{ key: { sessionId: 1 }, unique: true }, { key: { createdAt: 1 }, expireAfterSeconds: 900 }]);
  await sessions.insertOne({ sessionId: "s1", state: "pending_email", createdAt: new Date(clock - 60_000) });
  return memory;
}

// memory-records' export imports unchanged (the same documents, dates as dates, and the same indexes), and this store's
// export imports back into memory-records. The two are compared document by document, as the class says. `now` is the
// clock of both stores.
export async function carriesOver(open: Open, now: () => Date): Promise<void> {
  const memory = await memoryShop(now);
  const exported = memory.exportAll();
  const records = await open();
  assert.deepEqual(await records.importAll(exported), { collections: 4, records: 5 });
  for (const name of memory.names()) {
    assert.deepEqual(byId(await records.collection(name).find({})), byId(await memory.collection(name).find({})), name);
    assert.deepEqual(byKey(await records.collection(name).listIndexes()), byKey(await memory.collection(name).listIndexes()), name);
  }
  const moved = await records.exportAll();
  assert.deepEqual(exportedLines(moved), exportedLines(exported));
  const back = createStore({ now });
  assert.deepEqual(back.importAll(moved), { collections: 4, records: 5 });
  assert.deepEqual(exportedLines(back.exportAll()), exportedLines(exported));
  await records.close();
}

// The records class's own check (classes/records-class/check.mjs) without its clock-driven expiry, which needs the
// stand-in's clock; the real expiry is in tests/mongodb/mongodb.test.ts.
export async function classBehaviours(m: Entry, open: Open): Promise<void> {
  const clock = Date.parse("2026-03-02T10:00:00.000Z");
  const now = () => new Date(clock);

  assert.match(m.newId(now), /^[0-9a-f]{24}$/);
  assert.equal(m.newId(now).slice(0, 8), Math.floor(clock / 1000).toString(16).padStart(8, "0"));
  assert.notEqual(m.newId(now), m.newId(now));
  assert.equal(m.validName("giftCards"), true);
  assert.equal(m.validName("1bad"), false);
  assert.equal(m.validName("a.b"), false);
  assert.equal(m.isDuplicateKey(new m.RecordsError("duplicate-key", "x")), true);
  assert.equal(m.isDuplicateKey(new m.RecordsError("invalid-filter", "x")), false);
  assert.equal(m.isDuplicateKey(new Error("x")), false);

  const records = await open();
  assert.equal(records.kind, "mongodb");
  assert.throws(() => records.collection("no spaces"), (error: { code?: string }) => error.code === "invalid-name");

  // Copies in and out; dates survive; undefined fields are not stored; ids are generated or kept.
  const items = records.collection("items");
  const when = new Date("2026-03-01T09:30:00.000Z");
  const input: Record<string, unknown> = { name: "Massage", tags: ["body"], nested: { minutes: 60 }, at: when, gone: undefined };
  const { insertedId } = await items.insertOne(input);
  assert.match(insertedId, /^[0-9a-f]{24}$/);
  assert.equal(input._id, undefined);
  (input.nested as { minutes: number }).minutes = 1;
  const stored = (await items.findOne({ _id: insertedId })) as Doc & { nested: { minutes: number } };
  assert.deepEqual(stored, { _id: insertedId, name: "Massage", tags: ["body"], nested: { minutes: 60 }, at: when });
  assert.ok(stored.at instanceof Date);
  assert.equal(Object.hasOwn(stored, "gone"), false);
  stored.nested.minutes = 2;
  assert.equal(((await items.findOne({ _id: insertedId })) as typeof stored).nested.minutes, 60);
  await items.insertOne({ _id: "facial", name: "Facial", tags: ["face", "skin"], nested: { minutes: 45 }, price: 8000, at: new Date("2026-03-05T12:00:00Z") });
  await code(items.insertOne({ _id: "facial", name: "Again" }), "duplicate-key");
  await code(items.insertOne({ _id: "x", $bad: 1 }), "invalid-document");
  await code(items.insertOne(JSON.parse('{"_id":"x","__proto__":{"admin":true}}')), "invalid-document");
  await code(items.insertOne({ _id: "x", "nul\u0000name": 1 }), "invalid-document");
  await items.insertOne({ _id: "wrap", name: "Wrap", tags: [], price: 5000, status: null, lines: [{ slug: "a", minutes: 30 }, { slug: "b", minutes: 15 }] });

  // Filters. Without a sort the order of the matches is not fixed, so unsorted results are compared sorted.
  const ids = async (filter: Record<string, unknown>, options?: { sort?: Record<string, 1 | -1>; skip?: number; limit?: number }) => {
    const found = (await items.find(filter, options)).map((doc) => doc._id);
    return options?.sort ? found : found.sort();
  };
  assert.deepEqual(await ids({ name: "Facial" }), ["facial"]);
  assert.deepEqual(await ids({ tags: "skin" }), ["facial"]);
  assert.deepEqual(await ids({ "nested.minutes": { $gte: 50 } }), [insertedId]);
  assert.deepEqual(await ids({ "lines.slug": "b" }), ["wrap"]);
  assert.deepEqual(await ids({ price: { $ne: 8000 } }), [insertedId, "wrap"]);
  assert.deepEqual(await ids({ status: null }), [insertedId, "facial", "wrap"]);
  assert.deepEqual(await ids({ status: { $ne: null } }), []);
  assert.deepEqual(await ids({ price: { $exists: true } }), ["facial", "wrap"]);
  assert.deepEqual(await ids({ price: { $exists: false } }), [insertedId]);
  assert.deepEqual(await ids({ _id: { $in: ["wrap", "facial", "none"] } }), ["facial", "wrap"]);
  assert.deepEqual(await ids({ _id: { $nin: ["wrap"] } }), [insertedId, "facial"]);
  assert.deepEqual(await ids({ price: { $gt: 5000, $lte: 8000 } }), ["facial"]);
  assert.deepEqual(await ids({ at: { $lt: new Date("2026-03-02T00:00:00Z") } }), [insertedId]);
  assert.deepEqual(await ids({ name: { $gte: "M" } }), [insertedId, "wrap"]);
  assert.deepEqual(await ids({ $or: [{ name: "Wrap" }, { price: 8000 }] }), ["facial", "wrap"]);
  assert.deepEqual(await ids({ $and: [{ tags: "face" }, { price: { $gt: 1 } }] }), ["facial"]);
  assert.deepEqual(await ids({ nested: { minutes: 60 } }), [insertedId]);
  assert.deepEqual(await ids({ lines: { slug: "a", minutes: 30 } }), ["wrap"]);
  assert.deepEqual(await ids({ lines: { minutes: 30, slug: "a" } }), []);
  assert.deepEqual(await ids({ lines: { $in: [{ slug: "b", minutes: 15 }] } }), ["wrap"]);
  assert.deepEqual(await ids({ status: { $gte: null } }), []);
  assert.deepEqual(await ids({ nested: { $gt: {} } }), []);
  await code(items.find({ price: { $regex: "x" } }), "invalid-filter");
  await code(items.find({ price: undefined }), "invalid-filter");
  await code(items.find({ name: /Fac/ }), "invalid-filter");
  await code(items.find({ name: { $in: [/Fac/] } }), "invalid-filter");
  await code(items.find({ "__proto__.admin": true }), "invalid-filter");
  const none = records.collection("none");
  await code(none.find({ price: { $regex: "x" } }), "invalid-filter");
  await code(none.countDocuments({ $or: [{ a: 1 }, { b: { $where: "x" } }] }), "invalid-filter");
  await code(none.find({}, { projection: { a: 2 } as never }), "invalid-filter");
  await code(items.find({ name: "Facial", $or: [{ price: 8000 }, { price: { $regex: "x" } }] }), "invalid-filter");
  await code(items.find({ name: "none", price: { $regex: "x" } }), "invalid-filter");
  assert.equal(await items.countDocuments({}), 3);
  assert.equal(await items.countDocuments({ price: { $gt: 0 } }), 2);

  // Sort, skip, limit and projection.
  assert.deepEqual(await ids({}, { sort: { price: -1 } }), ["facial", "wrap", insertedId]);
  assert.deepEqual(await ids({}, { sort: { price: 1 } }), [insertedId, "wrap", "facial"]);
  assert.deepEqual(await ids({}, { sort: { price: -1 }, skip: 1, limit: 1 }), ["wrap"]);
  assert.deepEqual(await items.findOne({ _id: "facial" }, { projection: { name: 1 } }), { _id: "facial", name: "Facial" });
  assert.deepEqual(await items.findOne({ _id: "facial" }, { projection: { name: 1, _id: 0 } }), { name: "Facial" });
  assert.deepEqual(await items.findOne({ _id: "facial" }, { projection: { _id: 1 } }), { _id: "facial" });
  assert.deepEqual(Object.keys((await items.findOne({ _id: "wrap" }, { projection: { lines: 0, tags: 0 } })) as Doc).sort(), ["_id", "name", "price", "status"]);
  assert.equal(await items.findOne({ name: "none" }), null);
  const mixed = records.collection("mixed");
  const values: Array<[string, unknown]> = [["null", null], ["two", 2], ["half", 1.5], ["upper", "B"], ["text", "a"], ["bmp", "\uFFFD"],
    ["astral", "\u{1F600}"], ["object", { a: 1 }], ["false", false], ["true", true], ["date", new Date("2026-01-01T00:00:00Z")]];
  for (const [id, v] of values) await mixed.insertOne({ _id: id, v });
  const ascending = ["null", "half", "two", "upper", "text", "bmp", "astral", "object", "false", "true", "date"];
  assert.deepEqual((await mixed.find({}, { sort: { v: 1 } })).map((doc) => doc._id), ascending);
  assert.deepEqual((await mixed.find({}, { sort: { v: -1 } })).map((doc) => doc._id), [...ascending].reverse());
  assert.deepEqual((await mixed.find({ v: { $gt: "\uFFFD" } })).map((doc) => doc._id), ["astral"]);

  // Updates.
  assert.deepEqual(await items.updateOne({ _id: "facial" }, { $set: { "nested.minutes": 50, offer: { percent: 10 } }, $inc: { price: -500, sold: 1 } }),
    { matchedCount: 1, modifiedCount: 1, upsertedId: null });
  const facial = (await items.findOne({ _id: "facial" })) as Doc & { nested: { minutes: number } };
  assert.equal(facial.nested.minutes, 50);
  assert.equal(facial.price, 7500);
  assert.equal(facial.sold, 1);
  assert.deepEqual(facial.offer, { percent: 10 });
  assert.deepEqual(await items.updateOne({ _id: "facial" }, { $set: { price: 7500 } }), { matchedCount: 1, modifiedCount: 0, upsertedId: null });
  await items.updateOne({ _id: "facial" }, { $unset: { offer: "" } });
  assert.equal(Object.hasOwn((await items.findOne({ _id: "facial" })) as Doc, "offer"), false);
  await items.updateOne({ _id: "facial" }, { $set: { note: "x" } });
  await items.updateOne({ _id: "facial" }, { $set: { note: undefined } });
  assert.equal(Object.hasOwn((await items.findOne({ _id: "facial" })) as Doc, "note"), false);
  assert.deepEqual(await items.updateOne({ _id: "none" }, { $set: { a: 1 } }), { matchedCount: 0, modifiedCount: 0, upsertedId: null });
  await code(items.updateOne({ _id: "facial" }, { $push: { tags: "x" } } as never), "invalid-update");
  await code(items.updateOne({ _id: "facial" }, { $set: { _id: "other" } }), "invalid-update");
  await code(items.updateOne({ _id: "facial" }, { $inc: { name: 1 } }), "invalid-update");
  await code(items.updateOne({ _id: "facial" }, { $set: { offer: {}, "offer.percent": 5 } }), "invalid-update");
  await code(items.updateOne({ _id: "wrap" }, { $set: { "status.note": "x" } }), "invalid-update");
  const upserted = await items.updateOne({ _id: "settings-1", kind: "setting" }, { $set: { value: "regular" } }, { upsert: true });
  assert.equal(upserted.upsertedId, "settings-1");
  assert.deepEqual(await items.findOne({ _id: "settings-1" }), { _id: "settings-1", kind: "setting", value: "regular" });
  assert.deepEqual(await items.updateMany({ price: { $gt: 0 } }, { $set: { listed: true } }), { matchedCount: 2, modifiedCount: 2 });
  assert.deepEqual(await ids({ listed: true }), ["facial", "wrap"]);
  const notes = records.collection("notes");
  await notes.insertOne({ _id: "gap", tags: ["a"] });
  await notes.updateOne({ _id: "gap" }, { $set: { "tags.3": "d" } });
  assert.deepEqual(((await notes.findOne({ _id: "gap" })) as Doc & { tags: unknown[] }).tags, ["a", null, null, "d"]);

  // Upserts take the filter's equality fields; a filter that fixes no _id gets a generated one.
  const seeded = await notes.updateOne(
    { kind: { $in: ["hours"] }, $or: [{ size: "m" }], "shape.form": { $eq: "round" }, $and: [{ tone: "warm" }, { $or: [{ a: 1 }, { a: 2 }] }],
      price: { $gt: 1 }, tags: { $in: ["x", "y"] } },
    { $set: { value: "regular" } }, { upsert: true });
  assert.match(String(seeded.upsertedId), /^[0-9a-f]{24}$/);
  assert.deepEqual(await notes.findOne({ _id: seeded.upsertedId as string }),
    { _id: seeded.upsertedId, kind: "hours", size: "m", shape: { form: "round" }, tone: "warm", value: "regular" });
  assert.equal((await notes.updateOne({ _id: { $in: ["in-1"] } }, { $set: { v: 1 } }, { upsert: true })).upsertedId, "in-1");
  assert.equal((await notes.updateOne({ $or: [{ _id: "or-1" }] }, { $set: { v: 1 } }, { upsert: true })).upsertedId, "or-1");
  assert.equal((await notes.updateOne({ kind: "named" }, { $set: { _id: "named-1" } }, { upsert: true })).upsertedId, "named-1");
  await code(notes.updateOne({ $and: [{ kind: "a" }, { kind: "b" }] }, { $set: { v: 1 } }, { upsert: true }), "invalid-filter");
  await code(notes.updateOne({ _id: "fixed" }, { $set: { _id: "other" } }, { upsert: true }), "invalid-update");
  assert.equal(await notes.countDocuments({ _id: { $in: ["fixed", "other"] } }), 0);
  const claim = (await notes.findOneAndUpdate({ kind: "claim" }, { $inc: { count: 1 } }, { upsert: true, returnDocument: "after" })) as Doc;
  assert.match(claim._id, /^[0-9a-f]{24}$/);
  assert.deepEqual(claim, { _id: claim._id, kind: "claim", count: 1 });
  assert.deepEqual(await notes.findOneAndUpdate({ kind: "claim" }, { $inc: { count: 1 } }, { upsert: true, returnDocument: "after" }),
    { _id: claim._id, kind: "claim", count: 2 });
  assert.equal(await notes.findOneAndUpdate({ kind: "fresh" }, { $set: { a: 1 } }, { upsert: true }), null);
  assert.equal(await notes.countDocuments({ kind: "fresh" }), 1);

  // findOneAndUpdate: before by default, after on request, upsert, and one winner when callers race for a document.
  const before = (await items.findOneAndUpdate({ _id: "wrap" }, { $set: { status: "held" } })) as Doc;
  assert.equal(before.status, null);
  const after = (await items.findOneAndUpdate({ _id: "wrap" }, { $set: { status: "paid" } }, { returnDocument: "after" })) as Doc;
  assert.equal(after.status, "paid");
  assert.equal(await items.findOneAndUpdate({ _id: "none" }, { $set: { a: 1 } }), null);
  assert.deepEqual(await items.findOneAndUpdate({ _id: "made" }, { $set: { a: 1 } }, { upsert: true, returnDocument: "after" }), { _id: "made", a: 1 });
  const claims = await Promise.all([1, 2, 3].map(() => items.findOneAndUpdate({ _id: "wrap", status: "paid" }, { $set: { status: "cancelled" } })));
  assert.equal(claims.filter(Boolean).length, 1);
  const sortedClaim = (await items.findOneAndUpdate({ listed: true }, { $set: { first: true } }, { sort: { price: 1 }, returnDocument: "after" })) as Doc;
  assert.equal(sortedClaim._id, "wrap");

  // Deletes.
  assert.deepEqual(await items.deleteOne({ _id: "made" }), { deletedCount: 1 });
  assert.deepEqual(await items.deleteOne({ _id: "made" }), { deletedCount: 0 });
  assert.deepEqual(await items.deleteMany({ kind: "setting" }), { deletedCount: 1 });

  // Indexes: unique, sparse, replaced and expiring.
  const codes = records.collection("codes");
  await codes.createIndexes([{ key: { code: 1 }, unique: true }, { key: { session: 1 }, unique: true, sparse: true }]);
  await codes.insertOne({ code: "AAAA", session: "s1" });
  await code(codes.insertOne({ code: "AAAA" }), "duplicate-key");
  await codes.insertOne({ code: "BBBB" });
  await codes.insertOne({ code: "CCCC" });
  await code(codes.insertOne({ code: "DDDD", session: "s1" }), "duplicate-key");
  await code(codes.updateOne({ code: "BBBB" }, { $set: { code: "AAAA" } }), "duplicate-key");
  const plain = records.collection("plain");
  await plain.createIndexes([{ key: { email: 1 }, unique: true }]);
  await plain.insertOne({ name: "no email" });
  await code(plain.insertOne({ name: "also none" }), "duplicate-key");
  assert.deepEqual(byKey(await codes.listIndexes()), [{ key: { code: 1 }, unique: true }, { key: { session: 1 }, unique: true, sparse: true }]);
  await codes.createIndexes([{ key: { code: 1 }, unique: true }, { key: { session: 1 }, sparse: true }]);
  await codes.insertOne({ code: "DDDD", session: "s1" });
  assert.deepEqual(byKey(await codes.listIndexes()), [{ key: { code: 1 }, unique: true }, { key: { session: 1 }, sparse: true }]);
  const duplicates = records.collection("duplicates");
  await duplicates.createIndexes([{ key: { tag: 1 } }]);
  await duplicates.insertOne({ tag: "x" });
  await duplicates.insertOne({ tag: "x" });
  await code(duplicates.createIndexes([{ key: { tag: 1 }, unique: true }]), "duplicate-key");
  assert.deepEqual(await duplicates.listIndexes(), [{ key: { tag: 1 } }]);
  const pairs = records.collection("pairs");
  await pairs.createIndexes([{ key: { room: 1, slot: 1 }, unique: true, sparse: true }]);
  await pairs.insertOne({ room: "a" });
  await code(pairs.insertOne({ room: "a" }), "duplicate-key");
  await pairs.insertOne({ other: 1 });
  await pairs.insertOne({ other: 2 });
  await pairs.createIndexes([{ key: { slot: 1, room: 1 } }]);
  assert.equal((await pairs.listIndexes()).length, 2);
  await code(pairs.createIndexes([{ key: { room: 2 } } as never]), "invalid-filter");
  await code(pairs.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 0.5 }]), "invalid-filter");
  await code(pairs.createIndexes([{ key: { at: 1, room: 1 }, expireAfterSeconds: 60 }]), "invalid-filter");
  const sessions = records.collection("sessions");
  await sessions.createIndexes([{ key: { createdAt: 1 }, expireAfterSeconds: 3600 }]);
  await sessions.insertOne({ _id: "new", createdAt: new Date() });
  assert.deepEqual(await sessions.listIndexes(), [{ key: { createdAt: 1 }, expireAfterSeconds: 3600 }]);

  // Export and import: another store takes the data, its indexes and its dates.
  const exported = await records.exportAll();
  const lines = exported.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.every((line) => typeof line.collection === "string" && ("index" in line) !== ("document" in line)));
  const names = ["codes", "duplicates", "items", "mixed", "notes", "pairs", "plain", "sessions"];
  assert.deepEqual([...new Set(lines.map((line) => line.collection))], names);
  assert.ok(lines.some((line) => line.document && line.document.at && line.document.at.$date === when.toISOString()));
  const copy = await open();
  assert.deepEqual(await copy.importAll(exported), { collections: names.length, records: lines.filter((line) => line.document).length });
  const moved = (await copy.collection("items").findOne({ _id: insertedId })) as Doc & { at: Date };
  assert.ok(moved.at instanceof Date);
  assert.equal(moved.at.getTime(), when.getTime());
  assert.deepEqual(byKey(await copy.collection("codes").listIndexes()), [{ key: { code: 1 }, unique: true }, { key: { session: 1 }, sparse: true }]);
  await code(copy.collection("codes").insertOne({ code: "AAAA" }), "duplicate-key");
  await code(copy.importAll(exported), "duplicate-key");
  assert.equal(await copy.collection("items").countDocuments({}), 3);
  await code(copy.importAll('{"collection":"items"}\n'), "invalid-document");
  await code(copy.importAll('{"collection":"items","index":{"key":{"a":2}}}\n'), "invalid-document");
  assert.deepEqual(exportedLines(await copy.exportAll()), exportedLines(exported));

  // A closed handle refuses further use, and so do the collections taken from it.
  const taken = copy.collection("items");
  await copy.close();
  assert.throws(() => copy.collection("items"), (error: { code?: string }) => error.code === "unavailable");
  await code(taken.countDocuments({}), "unavailable");
  await code(copy.exportAll(), "unavailable");
  await records.close();
}

// What this store relies on from MongoDB, asked of a database object of the MongoDB driver (or of the records class's
// stand-in for it, which must answer the same).
export async function driverAnswers(database: { collection(name: string): any }): Promise<void> {
  const notes = database.collection("notes");
  const error = async (promise: Promise<unknown>, number: number) => {
    await assert.rejects(promise, (failure: { code?: unknown }) => {
      assert.equal(failure.code, number, String(failure));
      return true;
    });
  };
  // $setOnInsert joins the inserted document only, conflicts with another operator's field, and may not change a fixed _id.
  const inserted = await notes.updateOne({ kind: "a" }, { $set: { v: 1 }, $setOnInsert: { _id: "n1", made: true } }, { upsert: true });
  assert.equal(inserted.upsertedId, "n1");
  assert.deepEqual(await notes.findOne({ _id: "n1" }), { _id: "n1", kind: "a", v: 1, made: true });
  const matched = await notes.updateOne({ kind: "a" }, { $set: { v: 2 }, $setOnInsert: { _id: "n2", made: false } }, { upsert: true });
  assert.deepEqual([matched.matchedCount, matched.modifiedCount, matched.upsertedId], [1, 1, null]);
  assert.deepEqual(await notes.findOne({ _id: "n1" }), { _id: "n1", kind: "a", v: 2, made: true });
  assert.equal((await notes.updateOne({ kind: "a" }, { $setOnInsert: { made: false } }, { upsert: true })).modifiedCount, 0);
  await error(notes.updateOne({ kind: "b" }, { $set: { v: 1 }, $setOnInsert: { v: 2 } }, { upsert: true }), 40);
  await error(notes.updateOne({ _id: "fixed" }, { $set: { v: 1 }, $setOnInsert: { _id: "other" } }, { upsert: true }), 66);
  await error(notes.updateOne({ $and: [{ kind: "c" }, { kind: "d" }] }, { $set: { v: 1 } }, { upsert: true }), 54);
  assert.deepEqual(await notes.findOneAndUpdate({ kind: "e" }, { $inc: { n: 1 }, $setOnInsert: { _id: "n3" } }, { upsert: true, returnDocument: "after" }),
    { _id: "n3", kind: "e", n: 1 });
  // An index with an existing name and other options is refused; dropIndex removes one by name, but never _id_.
  await notes.createIndexes([{ key: { kind: 1 } }, { key: { at: 1 }, expireAfterSeconds: 60 }]);
  await error(notes.createIndexes([{ key: { kind: 1 }, unique: true }]), 86);
  await error(notes.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 120 }]), 85);
  await error(notes.createIndexes([{ key: { other: 1 } }, { key: { kind: 1 }, sparse: true }]), 86);
  assert.deepEqual((await notes.listIndexes().toArray()).map((index: { name: string }) => index.name), ["_id_", "kind_1", "at_1"]);
  assert.deepEqual(await notes.createIndexes([{ key: { kind: 1 } }]), ["kind_1"]);
  await notes.dropIndex("kind_1");
  await error(notes.dropIndex("kind_1"), 27);
  await error(notes.dropIndex("_id_"), 72);
  assert.deepEqual((await notes.listIndexes().toArray()).map((index: { name: string }) => index.name), ["_id_", "at_1"]);
}

// What MongoDB would accept with another meaning, or apply differently from the class, is refused or rewritten first.
export async function subsetLimits(open: Open): Promise<void> {
  const records = await open();
  const items = records.collection("items");
  await items.insertOne({ _id: "a", name: "Relaxing Massage", price: 6000, status: null, paid: true, offer: { percent: 10 } });
  await items.insertOne({ _id: "b", name: "Deep Facial", price: 8000 });
  const ids = async (filter: Record<string, unknown>) => (await items.find(filter)).map((doc) => doc._id);

  // Comparisons apply between two numbers, two texts or two dates only: MongoDB alone would also order null and booleans.
  assert.deepEqual(await ids({ status: { $gte: null } }), []);
  assert.deepEqual(await ids({ paid: { $gt: false } }), []);
  assert.deepEqual(await ids({ price: { $gt: 1, $lt: true } }), []);
  assert.deepEqual(await ids({ offer: { $gte: {} } }), []);
  assert.deepEqual(await ids({ price: { $gte: 6000 } }), ["a", "b"]);

  // Patterns, code and operators outside the subset never reach MongoDB.
  await code(items.find({ name: /Massage/ }), "invalid-filter");
  await code(items.find({ name: { $in: [/Massage/] } }), "invalid-filter");
  await code(items.find({ name: { $eq: /Massage/ } }), "invalid-filter");
  await code(items.find({ $where: "this.price > 0" }), "invalid-filter");
  await code(items.find({ $expr: { $gt: ["$price", 0] } }), "invalid-filter");
  await code(items.find({ tags: { $elemMatch: { $eq: "x" } } }), "invalid-filter");
  await code(items.find({ price: { $gt: 1, other: 2 } }), "invalid-filter");
  await code(items.find({ $or: [] }), "invalid-filter");
  await code(items.find({ "price.$bad": 1 }), "invalid-filter");
  await code(items.find({ price: { $gt: Number.NaN } }), "invalid-filter");
  await code(items.find({}, { sort: { price: 2 } as never }), "invalid-filter");
  await code(items.find({}, { projection: { name: 1, price: 0 } }), "invalid-filter");
  await code(items.find({}, { limit: -1 }), "invalid-filter");

  // Updates: only $set, $unset and $inc, each field once, never a field and a field inside it.
  await code(items.updateOne({ _id: "a" }, { $rename: { name: "title" } } as never), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $setOnInsert: { name: "x" } } as never), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $set: { offer: {}, "offer.percent": 5 } }), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $set: { price: 1 }, $inc: { price: 1 } }), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $unset: { _id: "" } }), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $inc: { price: "1" } } as never), "invalid-update");
  await code(items.updateOne({ _id: "a" }, {}), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $set: { "bad.$name": 1 } }), "invalid-update");
  await code(items.updateOne({ _id: "a" }, { $set: { note: { "a.b": 1 } } }), "invalid-document");
  // $set of undefined removes the field, as in memory-records (the driver would drop it and change nothing).
  await items.updateOne({ _id: "a" }, { $set: { note: "x" } });
  await items.updateOne({ _id: "a" }, { $set: { note: undefined } });
  assert.equal(Object.hasOwn((await items.findOne({ _id: "a" })) as Doc, "note"), false);

  // Documents: text ids only, storable values only.
  await code(items.insertOne({ _id: 7, name: "x" }), "invalid-document");
  await code(items.insertOne({ name: "x", at: new Date(Number.NaN) }), "invalid-document");
  await code(items.insertOne({ name: "x", price: Number.POSITIVE_INFINITY }), "invalid-document");
  await code(items.insertOne({ name: "x", "a.b": 1 }), "invalid-document");
  await code(items.insertOne({ name: "x", kind: new Map() }), "invalid-document");
  await code(items.updateOne({ _id: { a: 1 } } as never, { $set: { v: 1 } }, { upsert: true }), "invalid-document");

  // An upsert keeps the _id its filter fixes by $eq or inside $and, or the one $set gives.
  assert.equal((await items.updateOne({ _id: { $eq: "e1" } }, { $set: { v: 1 } }, { upsert: true })).upsertedId, "e1");
  assert.equal((await items.updateOne({ $and: [{ _id: "and1" }, { kind: "k" }] }, { $set: { v: 1 } }, { upsert: true })).upsertedId, "and1");
  assert.equal((await items.updateOne({ kind: "named" }, { $set: { _id: "named-1", v: 1 } }, { upsert: true })).upsertedId, "named-1");
  assert.deepEqual(await items.findOne({ _id: "and1" }), { _id: "and1", kind: "k", v: 1 });

  // Indexes: whole seconds of expiry on one field, directions 1 and -1.
  await code(items.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 2 ** 40 }]), "invalid-filter");
  await code(items.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 59.5 }]), "invalid-filter");
  await code(items.createIndexes([{ key: { at: 1, price: 1 }, expireAfterSeconds: 60 }]), "invalid-filter");
  await code(items.createIndexes([{ key: { price: 0 } } as never]), "invalid-filter");
  await code(items.createIndexes([{ key: {} }]), "invalid-filter");
  await items.createIndexes([{ key: { at: 1 }, expireAfterSeconds: 2147483647 }]);
  assert.deepEqual(await items.listIndexes(), [{ key: { at: 1 }, expireAfterSeconds: 2147483647 }]);
  await records.close();
}

// The source's own queries give the same answers here (see SOURCE.md).
export async function sourceQueries(m: Entry, open: Open): Promise<void> {
  const records = await open();
  const now = Date.parse("2026-06-01T12:00:00Z");
  const reservations = records.collection("reservations");
  await reservations.insertOne({ giftCardCode: "AAAA-BBBB-CCCC", status: "confirmed", createdAt: new Date(now - 3600_000) });
  await reservations.insertOne({ giftCardCode: "AAAA-BBBB-CCCC", status: "awaiting_payment", createdAt: new Date(now - 60_000) });
  await reservations.insertOne({ giftCardCode: "AAAA-BBBB-CCCC", status: "awaiting_payment", createdAt: new Date(now - 7200_000) });
  // Bookings that hold a gift card.
  const open1 = await reservations.countDocuments({
    giftCardCode: "AAAA-BBBB-CCCC",
    $or: [{ status: "confirmed" }, { status: "awaiting_payment", createdAt: { $gt: new Date(now - 40 * 60 * 1000) } }],
  });
  assert.equal(open1, 2);
  // Claim by either token, returning the reservation as it was.
  await reservations.insertOne({ _id: "r1", cancelToken: "t1", ownerCancelToken: "o1", status: "confirmed" });
  const claimed = await reservations.findOneAndUpdate(
    { $or: [{ cancelToken: "o1" }, { ownerCancelToken: "o1" }], status: { $in: ["confirmed", "pending"] } },
    { $set: { status: "cancelled", cancelledAt: new Date(now) } },
    { returnDocument: "before" },
  );
  assert.equal(claimed?.status, "confirmed");
  assert.equal(await reservations.findOneAndUpdate({ _id: "r1", status: { $in: ["confirmed", "pending"] } }, { $set: { status: "x" } }), null);
  // A projection.
  assert.deepEqual(await reservations.findOne({ _id: "r1" }, { projection: { status: 1, cancelReason: 1 } }), { _id: "r1", status: "cancelled" });

  // Scheduled activation, then the newest two.
  const promotions = records.collection("promotions");
  await promotions.insertOne({ _id: "p1", active: false, activateAt: new Date(now - 1000), deactivateAt: null, createdAt: new Date(now - 3000) });
  await promotions.insertOne({ _id: "p2", active: false, activateAt: null, deactivateAt: null, createdAt: new Date(now - 2000) });
  await promotions.insertOne({ _id: "p3", active: true, activateAt: null, deactivateAt: null, createdAt: new Date(now - 1000) });
  await promotions.insertOne({ _id: "p4", active: true, activateAt: null, deactivateAt: new Date(now - 1), createdAt: new Date(now) });
  assert.deepEqual(await promotions.updateMany({ activateAt: { $ne: null, $lte: new Date(now) }, active: false }, { $set: { active: true, updatedAt: new Date(now) } }),
    { matchedCount: 1, modifiedCount: 1 });
  assert.deepEqual(await promotions.updateMany({ deactivateAt: { $ne: null, $lte: new Date(now) }, active: true }, { $set: { active: false, updatedAt: new Date(now) } }),
    { matchedCount: 1, modifiedCount: 1 });
  assert.deepEqual((await promotions.find({ active: true }, { sort: { createdAt: -1 }, limit: 2 })).map((doc) => doc._id), ["p3", "p1"]);

  // The active schedule under a text _id, written with upsert.
  const settings = records.collection("settings");
  assert.equal((await settings.updateOne({ _id: "activeSchedule" }, { $set: { value: "quiet", updatedAt: new Date(now) } }, { upsert: true })).upsertedId, "activeSchedule");
  assert.deepEqual(await settings.updateOne({ _id: "activeSchedule" }, { $set: { value: "regular", updatedAt: new Date(now + 1) } }, { upsert: true }),
    { matchedCount: 1, modifiedCount: 1, upsertedId: null });
  assert.equal((await settings.findOne({ _id: "activeSchedule" }))?.value, "regular");

  // A code already taken is a duplicate key, and the retry with a new code succeeds.
  const cards = records.collection("giftCards");
  await cards.createIndexes([{ key: { code: 1 }, unique: true }, { key: { paymentReference: 1 }, unique: true, sparse: true }]);
  await cards.insertOne({ code: "AAAA-BBBB-CCCC", amount: 6000, paymentReference: "cs_1" });
  let attempts = 0;
  for (const candidate of ["AAAA-BBBB-CCCC", "DDDD-EEEE-FFFF"]) {
    attempts++;
    try {
      await cards.insertOne({ code: candidate, amount: 7500 });
      break;
    } catch (error) {
      if (!m.isDuplicateKey(error)) throw error;
    }
  }
  assert.equal(attempts, 2);
  assert.equal(await cards.countDocuments({}), 2);

  // Overdue vouchers of a plan expire, then the plan's list, newest first.
  const vouchers = records.collection("memberVouchers");
  await vouchers.insertOne({ _id: "v1", planId: "plan-1", code: "V1", status: "active", expiresAt: new Date(now - 1000), issuedAt: new Date(now - 3000) });
  await vouchers.insertOne({ _id: "v2", planId: "plan-1", code: "V2", status: "active", expiresAt: new Date(now + 86_400_000), issuedAt: new Date(now - 2000) });
  await vouchers.insertOne({ _id: "v3", planId: "plan-2", code: "V3", status: "active", expiresAt: new Date(now - 1000), issuedAt: new Date(now - 1000) });
  assert.deepEqual(await vouchers.updateMany({ planId: "plan-1", status: "active", expiresAt: { $lt: new Date(now) } }, { $set: { status: "expired" } }),
    { matchedCount: 1, modifiedCount: 1 });
  assert.deepEqual(await vouchers.find({ planId: "plan-1" }, { sort: { issuedAt: -1 }, projection: { code: 1, status: 1, _id: 0 } }),
    [{ code: "V2", status: "active" }, { code: "V1", status: "expired" }]);

  // One approval per session, then the plan counts its members.
  const sessions = records.collection("inscriptionSessions");
  const plans = records.collection("memberPlans");
  await plans.insertOne({ _id: "plan-1", inscribedCount: 0 });
  await sessions.insertOne({ sessionId: "s1", planId: "plan-1", state: "pending_approval", createdAt: new Date(now) });
  const approvals = await Promise.all([1, 2].map(() => sessions.findOneAndUpdate(
    { sessionId: "s1", state: "pending_approval" }, { $set: { state: "approved", updatedAt: new Date(now) } }, { returnDocument: "before" })));
  assert.equal(approvals.filter(Boolean).length, 1);
  await plans.updateOne({ _id: "plan-1" }, { $inc: { inscribedCount: 1 }, $set: { updatedAt: new Date(now) } });
  assert.equal((await plans.findOne({ _id: "plan-1" }))?.inscribedCount, 1);
  await records.close();
}
