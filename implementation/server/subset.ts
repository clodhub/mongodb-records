// The records class's part of the MongoDB query language, checked here and written in the form MongoDB applies the same
// way: anything outside it is refused before it reaches the database. No imports.

export type Id = string;
export type Doc = { _id: Id; [field: string]: unknown };
export type Filter = Record<string, unknown>;
export type Update = { $set?: Record<string, unknown>; $unset?: Record<string, unknown>; $inc?: Record<string, number> };
export type Sort = Record<string, 1 | -1>;
export type FindOptions = { sort?: Sort; skip?: number; limit?: number; projection?: Record<string, 0 | 1> };
export type IndexSpec = { key: Record<string, 1 | -1>; unique?: boolean; sparse?: boolean; expireAfterSeconds?: number };
export type UpdateOptions = { upsert?: boolean };
export type FindOneAndUpdateOptions = { returnDocument?: "before" | "after"; upsert?: boolean; sort?: Sort };
export type UpdateResult = { matchedCount: number; modifiedCount: number; upsertedId: Id | null };
export type ImportResult = { collections: number; records: number };
export type RecordsErrorCode =
  | "duplicate-key" | "invalid-filter" | "invalid-update" | "invalid-document" | "invalid-name" | "not-configured" | "unavailable";

export interface Collection<T extends Doc = Doc> {
  insertOne(doc: Partial<T> | Record<string, unknown>): Promise<{ insertedId: Id }>;
  findOne(filter?: Filter, options?: FindOptions): Promise<T | null>;
  find(filter?: Filter, options?: FindOptions): Promise<T[]>;
  countDocuments(filter?: Filter): Promise<number>;
  updateOne(filter: Filter, update: Update, options?: UpdateOptions): Promise<UpdateResult>;
  updateMany(filter: Filter, update: Update): Promise<{ matchedCount: number; modifiedCount: number }>;
  findOneAndUpdate(filter: Filter, update: Update, options?: FindOneAndUpdateOptions): Promise<T | null>;
  deleteOne(filter: Filter): Promise<{ deletedCount: number }>;
  deleteMany(filter: Filter): Promise<{ deletedCount: number }>;
  createIndexes(indexes: IndexSpec[]): Promise<void>;
  listIndexes(): Promise<IndexSpec[]>;
}

// The store every records component opens: collections by name, and a portable copy of everything.
export interface Records {
  readonly kind: string;
  collection<T extends Doc = Doc>(name: string): Collection<T>;
  exportAll(): Promise<string>;
  importAll(ndjson: string): Promise<ImportResult>;
  close(): Promise<void>;
}

export class RecordsError extends Error {
  readonly code: RecordsErrorCode;
  constructor(code: RecordsErrorCode, message: string) {
    super(message);
    this.name = "RecordsError";
    this.code = code;
  }
}

export function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "duplicate-key";
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function validName(name: unknown): name is string {
  return typeof name === "string" && NAME.test(name);
}

// 24 lowercase hexadecimal characters: the creation second, then eight random bytes.
export function newId(now: () => Date = () => new Date()): Id {
  const seconds = Math.floor(now().getTime() / 1000) >>> 0;
  const random = new Uint8Array(8);
  crypto.getRandomValues(random);
  return seconds.toString(16).padStart(8, "0") + Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Date) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function fail(code: RecordsErrorCode, message: string): never {
  throw new RecordsError(code, message);
}

// A copy that can be stored: plain objects, arrays, text, finite numbers, booleans, null and valid dates; undefined fields
// are dropped and undefined array items become null.
function storable(value: unknown, where: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("invalid-document", `${where}: numbers must be finite`);
    return value;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) fail("invalid-document", `${where}: invalid date`);
    return new Date(value.getTime());
  }
  if (Array.isArray(value)) return value.map((item, index) => (item === undefined ? null : storable(item, `${where}.${index}`)));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith("$") || key.includes(".") || key.includes("\u0000") || key === "" || key === "__proto__") {
        fail("invalid-document", `${where}: field name ${JSON.stringify(key)}`);
      }
      if (item !== undefined) out[key] = storable(item, where === "" ? key : `${where}.${key}`);
    }
    return out;
  }
  return fail("invalid-document", `${where}: unsupported value of type ${typeof value}`);
}

// The document as it is stored: a copy, _id first, generated when missing.
export function storedDocument(input: unknown, now: () => Date): Doc {
  if (!isPlainObject(input)) fail("invalid-document", "a document is an object");
  const { _id: given, ...fields } = storable(input, "") as Record<string, unknown>;
  const id = given === undefined || given === null ? newId(now) : given;
  if (typeof id !== "string" || id === "") fail("invalid-document", "_id is text");
  return { _id: id, ...fields };
}

function keysOf(path: string, code: RecordsErrorCode = "invalid-filter"): string[] {
  const keys = path.split(".");
  if (keys.some((key) => key === "" || key.startsWith("$") || key.includes("\u0000") || key === "__proto__")) fail(code, `field path ${JSON.stringify(path)}`);
  return keys;
}

function isOperatorObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  const operators = keys.filter((key) => key.startsWith("$")).length;
  if (operators > 0 && operators !== keys.length) fail("invalid-filter", "a condition mixes operators and fields");
  return operators > 0;
}

function argument(value: unknown, where: string): unknown {
  if (value === undefined) fail("invalid-filter", `${where} has no value`);
  try {
    return storable(value, where);
  } catch (error) {
    return fail("invalid-filter", (error as Error).message);
  }
}

// In the class a comparison applies only between two numbers, two texts or two dates; MongoDB compares any two values of
// one type, so a comparison with anything else becomes a condition that matches nothing.
function condition(path: string, operators: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let nothing = false;
  for (const [name, value] of Object.entries(operators)) {
    if (value === undefined) fail("invalid-filter", `${name} has no value`);
    switch (name) {
      case "$eq":
      case "$ne":
        out[name] = argument(value, `${path} ${name}`);
        break;
      case "$in":
      case "$nin":
        if (!Array.isArray(value)) fail("invalid-filter", `${name} needs an array`);
        out[name] = value.map((item) => argument(item, `${path} ${name}`));
        break;
      case "$exists":
        out[name] = Boolean(value);
        break;
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        const checked = argument(value, `${path} ${name}`);
        if (typeof checked === "number" || typeof checked === "string" || checked instanceof Date) out[name] = checked;
        else nothing = true;
        break;
      }
      default:
        fail("invalid-filter", `unsupported operator ${name}`);
    }
  }
  return nothing ? { $in: [] } : out;
}

export function queryFilter(filter: unknown): Filter {
  if (filter === undefined || filter === null) return {};
  if (!isPlainObject(filter)) fail("invalid-filter", "a filter is an object");
  const out: Filter = {};
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) fail("invalid-filter", `${key} has no value`);
    if (key === "$or" || key === "$and") {
      if (!Array.isArray(value) || value.length === 0) fail("invalid-filter", `${key} needs a non-empty array`);
      out[key] = value.map((part) => {
        if (!isPlainObject(part)) fail("invalid-filter", "a filter is an object");
        return queryFilter(part);
      });
      continue;
    }
    if (key.startsWith("$")) fail("invalid-filter", `unsupported operator ${key}`);
    keysOf(key);
    out[key] = isOperatorObject(value) ? condition(key, value) : argument(value, key);
  }
  return out;
}

export function sortOf(sort: unknown): Sort | undefined {
  if (!sort) return undefined;
  if (!isPlainObject(sort)) fail("invalid-filter", "sort directions are 1 and -1");
  for (const [path, direction] of Object.entries(sort)) {
    if (direction !== 1 && direction !== -1) fail("invalid-filter", "sort directions are 1 and -1");
    keysOf(path);
  }
  return Object.keys(sort).length ? { ...(sort as Sort) } : undefined;
}

function projectionOf(projection: unknown): Record<string, 0 | 1> | undefined {
  if (!projection) return undefined;
  const rule = "projections name top-level fields with 0 or 1";
  if (!isPlainObject(projection)) fail("invalid-filter", rule);
  const entries = Object.entries(projection);
  for (const [key, value] of entries) {
    if ((value !== 0 && value !== 1) || key === "" || key.includes(".") || key.startsWith("$")) fail("invalid-filter", rule);
  }
  const included = entries.some(([key, value]) => key !== "_id" && value === 1);
  const excluded = entries.some(([key, value]) => key !== "_id" && value === 0);
  if (included && excluded) fail("invalid-filter", "a projection either includes or excludes fields");
  return entries.length ? { ...(projection as Record<string, 0 | 1>) } : undefined;
}

// The options of find (and of findOne without limit) that the class has, checked.
export function findOptions(options: unknown, withLimit = true): FindOptions {
  const given = isPlainObject(options) ? options : {};
  const out: FindOptions = {};
  const sort = sortOf(given.sort);
  if (sort) out.sort = sort;
  const skip = given.skip ?? 0;
  if (!Number.isInteger(skip) || (skip as number) < 0) fail("invalid-filter", "skip is a whole number");
  if (skip) out.skip = skip as number;
  if (withLimit && given.limit !== undefined) {
    if (!Number.isInteger(given.limit) || (given.limit as number) < 0) fail("invalid-filter", "limit is a whole number");
    if (given.limit) out.limit = given.limit as number;
  }
  const projection = projectionOf(given.projection);
  if (projection) out.projection = projection;
  return out;
}


function updateKeys(path: string): string[] {
  return keysOf(path, "invalid-update");
}

// An update of $set, $unset and $inc, checked; a $set of undefined removes the field, as it does in memory-records.
export function updateOf(update: unknown): Update {
  if (!isPlainObject(update)) fail("invalid-update", "an update is an object");
  const names = Object.keys(update);
  if (names.length === 0) fail("invalid-update", "an update needs $set, $unset or $inc");
  const paths: string[] = [];
  for (const name of names) {
    if (name !== "$set" && name !== "$unset" && name !== "$inc") fail("invalid-update", `unsupported update operator ${name}`);
    const fields = update[name];
    if (!isPlainObject(fields)) fail("invalid-update", `${name} takes an object`);
    for (const path of Object.keys(fields)) {
      if (paths.includes(path)) fail("invalid-update", `${path} is changed twice`);
      paths.push(path);
    }
  }
  const set: Record<string, unknown> = {};
  const unset: Record<string, unknown> = {};
  const inc: Record<string, number> = {};
  for (const [path, value] of Object.entries((update.$set ?? {}) as Record<string, unknown>)) {
    updateKeys(path);
    if (value === undefined) unset[path] = "";
    else set[path] = storable(value, path);
  }
  for (const path of Object.keys((update.$unset ?? {}) as Record<string, unknown>)) {
    if (path === "_id") fail("invalid-update", "_id cannot be removed");
    updateKeys(path);
    unset[path] = "";
  }
  for (const [path, amount] of Object.entries((update.$inc ?? {}) as Record<string, unknown>)) {
    if (typeof amount !== "number" || !Number.isFinite(amount)) fail("invalid-update", `$inc ${path} takes a number`);
    updateKeys(path);
    inc[path] = amount;
  }
  for (const path of paths) {
    const inside = paths.find((other) => other.startsWith(`${path}.`));
    if (inside) fail("invalid-update", `${path} and ${inside} change the same field`);
  }
  const out: Update = {};
  if (Object.keys(set).length) out.$set = set;
  if (Object.keys(unset).length) out.$unset = unset;
  if (Object.keys(inc).length) out.$inc = inc;
  return Object.keys(out).length ? out : { $set: {} };
}

function filterId(filter: Filter): unknown {
  for (const [key, value] of Object.entries(filter)) {
    if (key === "_id") {
      if (!isPlainObject(value) || !Object.keys(value).some((name) => name.startsWith("$"))) return value;
      if (Object.hasOwn(value, "$eq")) return value.$eq;
      if (Array.isArray(value.$in) && value.$in.length === 1) return value.$in[0];
    } else if (key === "$and" || (key === "$or" && (value as unknown[]).length === 1)) {
      for (const part of value as Filter[]) {
        const found = filterId(part);
        if (found !== undefined) return found;
      }
    }
  }
  return undefined;
}

// The _id MongoDB gives the document an upsert inserts: $set._id, or an equality on _id in the filter (directly, through
// $eq or a one-value $in, inside $and or a one-clause $or); undefined when MongoDB would make an ObjectId.
export function upsertId(filter: Filter, update: Update): unknown {
  if (update.$set && Object.hasOwn(update.$set, "_id")) return update.$set._id;
  return filterId(filter);
}

// MongoDB keeps whole seconds of expiry, up to the largest 32-bit integer.
const LONGEST_EXPIRY = 2147483647;

export function indexSpec(index: unknown): IndexSpec {
  if (!isPlainObject(index) || !isPlainObject(index.key) || Object.keys(index.key).length === 0) fail("invalid-filter", "an index needs a key");
  for (const [path, direction] of Object.entries(index.key)) {
    keysOf(path);
    if (direction !== 1 && direction !== -1) fail("invalid-filter", "index directions are 1 and -1");
  }
  const spec: IndexSpec = { key: { ...(index.key as Record<string, 1 | -1>) } };
  if (index.unique) spec.unique = true;
  if (index.sparse) spec.sparse = true;
  if (index.expireAfterSeconds !== undefined) {
    const seconds = index.expireAfterSeconds;
    if (!Number.isInteger(seconds) || (seconds as number) < 0 || (seconds as number) > LONGEST_EXPIRY || Object.keys(index.key).length !== 1) {
      fail("invalid-filter", `expireAfterSeconds is a whole number of seconds up to ${LONGEST_EXPIRY} on a one-field index`);
    }
    spec.expireAfterSeconds = seconds as number;
  }
  return spec;
}

// An index as MongoDB lists it, in the class's form; null for the built-in _id index and for kinds the class does not have
// (text, geospatial, hashed), which only something outside this store can create.
export function listedIndex(index: Record<string, unknown>): IndexSpec | null {
  const key = index.key;
  if (index.name === "_id_" || !isPlainObject(key) || !Object.values(key).every((direction) => direction === 1 || direction === -1)) return null;
  const spec: IndexSpec = { key: { ...(key as Record<string, 1 | -1>) } };
  if (index.unique === true) spec.unique = true;
  if (index.sparse === true) spec.sparse = true;
  if (typeof index.expireAfterSeconds === "number") spec.expireAfterSeconds = index.expireAfterSeconds;
  return spec;
}

export function sameIndex(a: IndexSpec, b: IndexSpec): boolean {
  return sameKey(a.key, b.key) && Boolean(a.unique) === Boolean(b.unique) && Boolean(a.sparse) === Boolean(b.sparse) &&
    (a.expireAfterSeconds ?? -1) === (b.expireAfterSeconds ?? -1);
}

// MongoDB tells two keys apart by their field order too.
export function sameKey(a: unknown, b: unknown): boolean {
  return isPlainObject(a) && isPlainObject(b) && JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b));
}

export function encode(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map(encode);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  return value;
}

export function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$date" && typeof value.$date === "string") {
      const date = new Date(value.$date);
      if (Number.isNaN(date.getTime())) fail("invalid-document", `invalid date ${value.$date}`);
      return date;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  }
  return value;
}

// One line per index, then one per document, collection by collection in name order.
export function exportLines(tables: Array<{ name: string; indexes: IndexSpec[]; docs: Doc[] }>): string {
  const lines: string[] = [];
  for (const table of [...tables].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    for (const index of table.indexes) lines.push(JSON.stringify({ collection: table.name, index }));
    for (const doc of table.docs) lines.push(JSON.stringify({ collection: table.name, document: encode(doc) }));
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}

export type ImportLine = { collection: string; index?: IndexSpec; document?: Doc };

// Every line of an export, checked as the store checks what it writes.
export function parseLines(ndjson: unknown): ImportLine[] {
  if (typeof ndjson !== "string") fail("invalid-document", "an export is text");
  const out: ImportLine[] = [];
  ndjson.split("\n").forEach((line, number) => {
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      fail("invalid-document", `line ${number + 1} is not JSON`);
    }
    if (!isPlainObject(value) || !validName(value.collection) || (value.index === undefined) === (value.document === undefined)) {
      fail("invalid-document", `line ${number + 1} needs a collection and either an index or a document`);
    }
    if (value.index !== undefined) {
      try {
        out.push({ collection: value.collection, index: indexSpec(value.index) });
      } catch (error) {
        fail("invalid-document", `line ${number + 1}: ${(error as Error).message}`);
      }
      return;
    }
    const doc = decode(value.document);
    if (!isPlainObject(doc) || typeof doc._id !== "string" || doc._id === "") fail("invalid-document", `line ${number + 1}: a document needs a text _id`);
    out.push({ collection: value.collection, document: storedDocument(doc, () => new Date()) });
  });
  return out;
}
