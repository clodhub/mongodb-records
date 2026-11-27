import { rawSettings } from "./settings.ts";
import {
  RecordsError, exportLines, fail, findOptions, indexSpec, listedIndex, newId, parseLines, queryFilter, sameIndex, sameKey, sortOf,
  storedDocument, updateOf, upsertId, validName,
  type Collection, type Doc, type Filter, type Id, type ImportResult, type IndexSpec, type Records, type RecordsErrorCode, type Update,
} from "./subset.ts";

export type MongodbRecordsSettings = { database: string; uriVariable: string };

export const DEFAULT_SETTINGS: MongodbRecordsSettings = { database: "shop", uriVariable: "MONGODB_URI" };

// A value still in its {{name}} form (the source, before installation renders it) takes the default.
const unrendered = (value: unknown) => typeof value === "string" && /^\{\{[A-Za-z][A-Za-z0-9_.-]*\}\}$/.test(value);

export function settingsFrom(raw: { database?: unknown; uriVariable?: unknown }): MongodbRecordsSettings {
  const database = raw.database === undefined || unrendered(raw.database) ? DEFAULT_SETTINGS.database : raw.database;
  const uriVariable = raw.uriVariable === undefined || unrendered(raw.uriVariable) ? DEFAULT_SETTINGS.uriVariable : raw.uriVariable;
  if (typeof database !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(database)) throw new RangeError("database is a slug: lower-case letters, digits and hyphens");
  if (typeof uriVariable !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(uriVariable)) {
    throw new RangeError("uriVariable names an environment variable: capital letters, digits and underscores");
  }
  return { database, uriVariable };
}

export const installedSettings = (): MongodbRecordsSettings => settingsFrom(rawSettings);

export type OpenOptions = {
  env?: Record<string, string | undefined>;
  driver?: unknown;
  directory?: string | null;
  now?: () => Date;
  settings?: Partial<MongodbRecordsSettings>;
};

// The parts of the MongoDB Node driver 7 this store uses.
type Listing = Record<string, unknown>;
type Cursor = { toArray(): Promise<Listing[]> };
type Target = {
  insertOne(doc: Doc): Promise<unknown>;
  insertMany(docs: Doc[], options: { ordered: boolean }): Promise<unknown>;
  findOne(filter: Filter, options: object): Promise<Doc | null>;
  find(filter: Filter, options: object): Cursor;
  countDocuments(filter: Filter): Promise<number>;
  updateOne(filter: Filter, update: object, options: object): Promise<{ matchedCount: number; modifiedCount: number; upsertedId?: unknown }>;
  updateMany(filter: Filter, update: object): Promise<{ matchedCount: number; modifiedCount: number }>;
  findOneAndUpdate(filter: Filter, update: object, options: object): Promise<Doc | null>;
  deleteOne(filter: Filter): Promise<{ deletedCount: number }>;
  deleteMany(filter: Filter): Promise<{ deletedCount: number }>;
  createIndexes(indexes: IndexSpec[]): Promise<unknown>;
  listIndexes(): Cursor;
  dropIndex(name: string): Promise<unknown>;
};
type Database = { collection(name: string): Target; listCollections(filter: object, options: object): Cursor };
type Client = { db(name: string): Database; close(): Promise<unknown> };
type Driver = { MongoClient?: new (uri: string, options: { ignoreUndefined: boolean }) => Client & { connect(): Promise<unknown> }; default?: Driver };

// Server error codes for a request it cannot apply to the stored documents: a value of another type, a path through a
// value that is not an object, a changed _id, a document too large or too deep, an index it cannot build.
const REFUSED = new Set([2, 9, 14, 15, 28, 40, 52, 55, 56, 57, 66, 67, 197, 10334]);
// Errors the driver raises before sending, for a document it cannot write as BSON.
const UNWRITABLE = new Set(["RangeError", "BSONError", "MongoInvalidArgumentError"]);
// MongoDB refuses an index whose key an existing index has with other options.
const CONFLICTS = new Set([85, 86]);

function failure(error: unknown, invalid: RecordsErrorCode): RecordsError {
  if (error instanceof RecordsError) return error;
  const { code, name, message } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; name?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : String(error);
  if (code === 11000 || code === 11001) return new RecordsError("duplicate-key", text);
  // An upsert that inserts, whose filter gives a field twice.
  if (code === 54) return new RecordsError("invalid-filter", text);
  if (typeof code === "number" ? REFUSED.has(code) : UNWRITABLE.has(String(name))) return new RecordsError(invalid, text);
  return new RecordsError("unavailable", text);
}

async function call<T>(invalid: RecordsErrorCode, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw failure(error, invalid);
  }
}

async function rawIndexes(target: Target): Promise<Listing[]> {
  try {
    return await target.listIndexes().toArray();
  } catch (error) {
    if ((error as { code?: unknown }).code === 26) return [];
    throw error;
  }
}

const listed = (indexes: Listing[]) => indexes.map(listedIndex).filter((spec): spec is IndexSpec => spec !== null);

// MongoDB refuses to create an index whose key an index with other options (or another name) already has: an index with
// other options is replaced, and put back when the new one cannot be built.
async function putIndexes(target: Target, specs: IndexSpec[]): Promise<void> {
  try {
    await target.createIndexes(specs);
    return;
  } catch (error) {
    if (!CONFLICTS.has((error as { code?: unknown }).code as number)) throw error;
  }
  const existing = await rawIndexes(target);
  const missing: IndexSpec[] = [];
  for (const spec of specs) {
    const old = existing.find((index) => sameKey(index.key, spec.key));
    const previous = old ? listedIndex(old) : null;
    if (!old || !previous) {
      missing.push(spec);
      continue;
    }
    if (sameIndex(previous, spec)) continue;
    await target.dropIndex(String(old.name));
    try {
      await target.createIndexes([spec]);
    } catch (error) {
      await target.createIndexes([previous]).catch(() => undefined);
      throw error;
    }
  }
  if (missing.length) await target.createIndexes(missing);
}

// Puts a collection's indexes back as they were listed, to undo a failed import.
async function restoreIndexes(target: Target, before: Listing[]): Promise<void> {
  const kept = listed(before);
  for (const index of await rawIndexes(target)) {
    const spec = listedIndex(index);
    if (spec && !kept.some((old) => sameIndex(old, spec))) await target.dropIndex(String(index.name));
  }
  const now = listed(await rawIndexes(target));
  const missing = kept.filter((old) => !now.some((spec) => sameKey(spec.key, old.key)));
  if (missing.length) await target.createIndexes(missing);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

// MongoDB makes an ObjectId for the document an upsert inserts unless the filter or $set fixes its _id; ids here are text.
function withInsertId(filter: Filter, update: Update, now: () => Date): object {
  const id = upsertId(filter, update);
  if (id === undefined) return { ...update, $setOnInsert: { _id: newId(now) } };
  if (typeof id !== "string" || id === "") fail("invalid-document", "_id is text");
  return update;
}

function collectionOf(target: Target, live: () => void, now: () => Date): Collection {
  return {
    async insertOne(doc) {
      live();
      const stored = storedDocument(doc, now);
      await call("invalid-document", () => target.insertOne(stored));
      return { insertedId: stored._id };
    },
    async findOne(filter, options) {
      live();
      const where = queryFilter(filter);
      const query = findOptions(options, false);
      return call("invalid-filter", () => target.findOne(where, query));
    },
    async find(filter, options) {
      live();
      const where = queryFilter(filter);
      const query = findOptions(options);
      return call("invalid-filter", () => target.find(where, query).toArray() as Promise<Doc[]>);
    },
    async countDocuments(filter) {
      live();
      const where = queryFilter(filter);
      return call("invalid-filter", () => target.countDocuments(where));
    },
    async updateOne(filter, update, options) {
      live();
      const where = queryFilter(filter);
      const change = updateOf(update);
      const upsert = Boolean(options?.upsert);
      const sent = upsert ? withInsertId(where, change, now) : change;
      const result = await call("invalid-update", () => target.updateOne(where, sent, upsert ? { upsert } : {}));
      return { matchedCount: result.matchedCount, modifiedCount: result.modifiedCount, upsertedId: (result.upsertedId ?? null) as Id | null };
    },
    async updateMany(filter, update) {
      live();
      const where = queryFilter(filter);
      const change = updateOf(update);
      const result = await call("invalid-update", () => target.updateMany(where, change));
      return { matchedCount: result.matchedCount, modifiedCount: result.modifiedCount };
    },
    async findOneAndUpdate(filter, update, options) {
      live();
      const where = queryFilter(filter);
      const change = updateOf(update);
      const sort = sortOf(options?.sort);
      const upsert = Boolean(options?.upsert);
      const sent = upsert ? withInsertId(where, change, now) : change;
      const settings = { returnDocument: options?.returnDocument === "after" ? "after" : "before", ...(upsert ? { upsert } : {}), ...(sort ? { sort } : {}) };
      return call("invalid-update", () => target.findOneAndUpdate(where, sent, settings));
    },
    async deleteOne(filter) {
      live();
      const where = queryFilter(filter);
      const result = await call("invalid-filter", () => target.deleteOne(where));
      return { deletedCount: result.deletedCount };
    },
    async deleteMany(filter) {
      live();
      const where = queryFilter(filter);
      const result = await call("invalid-filter", () => target.deleteMany(where));
      return { deletedCount: result.deletedCount };
    },
    async createIndexes(indexes) {
      live();
      if (!Array.isArray(indexes)) fail("invalid-filter", "createIndexes takes a list");
      const specs = indexes.map(indexSpec);
      if (specs.length) await call("invalid-filter", () => putIndexes(target, specs));
    },
    async listIndexes() {
      live();
      return call("unavailable", async () => listed(await rawIndexes(target)));
    },
  };
}

async function exportDatabase(database: Database): Promise<string> {
  const names = (await database.listCollections({}, { nameOnly: true }).toArray())
    .filter((item) => (item.type ?? "collection") === "collection" && validName(item.name))
    .map((item) => item.name as string);
  const tables = [];
  for (const name of names) {
    const target = database.collection(name);
    tables.push({ name, indexes: listed(await rawIndexes(target)), docs: (await target.find({}, {}).toArray()) as Doc[] });
  }
  return exportLines(tables);
}

// Every line is checked, and no _id may repeat or be stored already, before anything is written; a later failure (a unique
// key the server finds taken) removes what the import wrote.
async function importDatabase(database: Database, ndjson: string): Promise<ImportResult> {
  const lines = parseLines(ndjson);
  const parts = new Map<string, { indexes: IndexSpec[]; docs: Doc[] }>();
  for (const line of lines) {
    const part = parts.get(line.collection) ?? { indexes: [], docs: [] };
    parts.set(line.collection, part);
    if (line.index) part.indexes.push(line.index);
    else part.docs.push(line.document as Doc);
  }
  for (const [name, part] of parts) {
    const ids = part.docs.map((doc) => doc._id);
    if (new Set(ids).size !== ids.length) fail("duplicate-key", `the import repeats an _id in ${name}`);
    const target = database.collection(name);
    for (const chunk of chunks(ids, 1000)) {
      const [found] = await call("unavailable", () => target.find({ _id: { $in: chunk } }, { projection: { _id: 1 }, limit: 1 }).toArray());
      if (found) fail("duplicate-key", `duplicate _id ${String(found._id)} in ${name}`);
    }
  }
  const undo: Array<() => Promise<unknown>> = [];
  try {
    for (const [name, part] of parts) {
      const target = database.collection(name);
      if (part.indexes.length) {
        const before = await rawIndexes(target);
        undo.push(() => restoreIndexes(target, before));
        await putIndexes(target, part.indexes);
      }
      if (part.docs.length) {
        const ids = part.docs.map((doc) => doc._id);
        undo.push(async () => {
          for (const chunk of chunks(ids, 1000)) await target.deleteMany({ _id: { $in: chunk } });
        });
        await target.insertMany(part.docs, { ordered: true });
      }
    }
  } catch (error) {
    for (const step of undo.reverse()) await step().catch(() => undefined);
    throw failure(error, "invalid-document");
  }
  return { collections: parts.size, records: lines.filter((line) => line.document).length };
}

async function connect(uri: string): Promise<Client> {
  let driver: Driver;
  try {
    driver = (await import("mongodb")) as unknown as Driver;
  } catch {
    throw new RecordsError("not-configured", "the application has not installed the mongodb package (npm install mongodb@7)");
  }
  const MongoClient = driver.MongoClient ?? driver.default?.MongoClient;
  if (!MongoClient) throw new RecordsError("not-configured", "the installed mongodb package has no MongoClient");
  let client;
  try {
    client = new MongoClient(uri, { ignoreUndefined: true });
  } catch (error) {
    throw new RecordsError("not-configured", `the connection string is not one MongoDB reads: ${(error as Error).message}`);
  }
  try {
    await client.connect();
  } catch (error) {
    await client.close().catch(() => undefined);
    throw new RecordsError("unavailable", `MongoDB cannot be reached: ${(error as Error).message}`);
  }
  return client;
}

type Entry = { client: Promise<Client>; opened: number };

// One client per connection string (or per given driver) in the process, so every request handler shares its connections.
const REGISTRY = Symbol.for("clodhub.mongodb-records");

function registry(): Map<unknown, Entry> {
  const host = globalThis as unknown as Record<symbol, Map<unknown, Entry> | undefined>;
  return (host[REGISTRY] ??= new Map());
}

// Documents in a MongoDB database, through the driver the application installs.
export async function openRecords(options: OpenOptions = {}): Promise<Records> {
  const settings = settingsFrom({ ...installedSettings(), ...options.settings });
  const now = options.now ?? (() => new Date());
  const given = (options.driver ?? null) as Client | null;
  if (given !== null && typeof given.db !== "function") throw new RecordsError("not-configured", "driver is a MongoDB client: an object with db(name)");
  let key: unknown = given;
  if (given === null) {
    const uri = (options.env ?? process.env)[settings.uriVariable];
    if (typeof uri !== "string" || uri.trim() === "") {
      throw new RecordsError("not-configured", `${settings.uriVariable} is not set: it holds the MongoDB connection string`);
    }
    key = uri;
  }
  const clients = registry();
  let entry = clients.get(key);
  if (!entry) {
    const created: Entry = { client: given === null ? connect(key as string) : Promise.resolve(given), opened: 0 };
    created.client.catch(() => {
      if (clients.get(key) === created) clients.delete(key);
    });
    clients.set(key, created);
    entry = created;
  }
  entry.opened++;
  const shared = entry;
  const client = await shared.client;
  const database = client.db(settings.database);
  let closed = false;
  const live = () => {
    if (closed) throw new RecordsError("unavailable", "the records store is closed");
  };
  return {
    kind: "mongodb",
    collection<T extends Doc = Doc>(name: string): Collection<T> {
      live();
      if (!validName(name)) throw new RecordsError("invalid-name", `collection name ${JSON.stringify(name)}`);
      return collectionOf(database.collection(name), live, now) as unknown as Collection<T>;
    },
    async exportAll() {
      live();
      return call("unavailable", () => exportDatabase(database));
    },
    async importAll(ndjson: string): Promise<ImportResult> {
      live();
      return importDatabase(database, ndjson);
    },
    async close() {
      if (closed) return;
      closed = true;
      shared.opened--;
      if (shared.opened > 0) return;
      if (clients.get(key) === shared) clients.delete(key);
      await client.close().catch(() => undefined);
    },
  };
}
