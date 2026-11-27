# MongoDB records component

## Purpose and facilities
The web shop keeps its bookings, gift cards, promotions, member prices and settings as documents. This component keeps them in a MongoDB database through the MongoDB Node driver 7 that the application installs (`mongodb`, imported only when the store opens), so the shop runs the same on a serverless host such as Netlify or Vercel and on its own machine. It implements the records class, the interface memory-records implements: the same filters (equality on dotted paths, `$eq $ne $gt $gte $lt $lte $in $nin $exists`, `$or`, `$and`), updates (`$set $unset $inc`, upsert), sorting, projection, unique, sparse and expiring indexes, and `findOneAndUpdate` claims. MongoDB accepts much more than that subset, so every filter, update, document, index and collection name is checked before it is sent, with the class's error codes; ids are text, never `ObjectId`. Its export is the records class's ndjson format, so a shop moves between memory-records and MongoDB by export and import.

Facilities: `records` (Document collections in MongoDB with the records class's filters, updates, sorting, unique and expiring indexes, export and import, checked before they reach the database).

## User inputs
`database` names the MongoDB database (`shop`; at most 38 characters on Atlas). `uriVariable` names the environment variable that holds the connection string (`MONGODB_URI`). `uri` is the secret reference whose value the deployment puts in that variable: the connection string Atlas or the owner's server gives, such as `mongodb+srv://<user>:<secret>@<cluster>.mongodb.net/`.

- `database` (string, slug; optional; default `shop`)
- `uri` (string, identifier; optional; secret, supplied only by reference)
- `uriVariable` (string, environment; optional; default `MONGODB_URI`)

## Artefacts and dependencies
`component.json` maps every `implementation/` source into `components/mongodb-records/`:

- `implementation/server/index.ts` -> `components/mongodb-records/server/index.ts`
- `implementation/server/records.ts` -> `components/mongodb-records/server/records.ts`
- `implementation/server/settings.ts` -> `components/mongodb-records/server/settings.ts`
- `implementation/server/subset.ts` -> `components/mongodb-records/server/subset.ts`

Dependencies: none bundled. At run time `server/records.ts` imports `mongodb` 7 from the application's installation. The platform suite's own npm project, `tests/mongodb/package-lock.json`, pins mongodb 7.1.0 and its eleven dependencies at the versions of the source's lock; `component.json` records them as upstream sources and `notices/npm/` holds their licence notices.
`tools.lock.json` pins verification tools: node 26.5, npm 11.17, mongod 8.2. Licence: `Apache-2.0` (`LICENCE`, `NOTICE`).

## Provided interfaces
- `interfaces/records.json` defines `records` (com.clodhub/records) version 1.0.0.

## Required interfaces
None.

## Integration
The application installs `mongodb` 7 (the storefront pins 7.1.0 and lists it in Next.js's `serverExternalPackages`), opens the store once per process with `openRecords()` and passes it to every component that requires records (`records.collection(name)`). All openers in a process with the same connection string share one MongoDB client, kept on `globalThis`, so every Next.js route handler and every warm serverless function reuses its connections; the last `close()` closes it. Server only: the browser never sees records or the connection string.

Where the records class leaves the answer open, this store gives MongoDB 8.2's, which differs from memory-records'. Components must not rely on either:

- Without a sort (and among documents that sort equal), a query that uses an index returns documents in index order, not in insertion order.
- Sorting on a field that holds an array uses its smallest element ascending and its largest descending.
- A unique index on a field holding an array refuses a second document with any of the same elements.
- The fields an update or an upsert adds are written in name order.
- Expired documents are removed by MongoDB's own monitor, which runs once a minute, and are found until then.
- `exportAll` reads collection by collection, so stop the shop while exporting; `importAll` undoes its writes when MongoDB refuses one part way, and no `_id` it brings may already be stored.

## Visual definition and connected examples
`visual/definition.json` maps its ports to the provided and required interfaces. `visual/examples/connected.json` connects the component to an illustrative application consumer. Both image formats and a text description are retained under `visual/output/`.

## Infrastructure
A MongoDB deployment and its connection string in the environment: an Atlas cluster (free, flex or dedicated) or MongoDB Community Server on the owner's machine. Atlas's free cluster holds 512 MB and takes 100 operations a second and 500 connections (https://www.mongodb.com/docs/atlas/reference/free-shared-limitations, checked 2026-11-26); `suitability.json` has the other profiles. MongoDB removes expired documents with its own monitor, once a minute by default, so callers check expiry dates themselves.

## Verification
`tests/web.test.ts` runs the records class's behaviours over the class's driver stand-in (`tests/fixtures/driver.mjs`), the subset's limits (what is refused or rewritten before MongoDB sees it), the source's queries, a memory-records export imported unchanged and back, what reaches the driver (text ids first, upsert ids, comparisons outside the class sent as conditions that match nothing), the mapping of driver errors, index replacement, all-or-nothing import, the connection (the environment variable, one client per connection string, `not-configured`, `unavailable`, no driver installed), the settings template and the example. The platform suite `tests/mongodb/mongodb.test.ts` starts `mongod` on a free port with a temporary data folder and runs the same behaviours against MongoDB with the driver its `package-lock.json` pins (mongodb 7.1.0, the source's version), plus MongoDB's own expiry, the stored types, index replacement, import undo, data the source wrote with ObjectId ids, and the answers this store relies on from MongoDB ($setOnInsert, dropIndex, a refused changed index), which the records class's driver stand-in must give too. The records class's suite (`classes/records-class/check.mjs`) checks every shared behaviour over its driver stand-in.

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)
- `node --test tests/mongodb/mongodb.test.ts` (mongodb, platform; tools: node 26.5, npm 11.17, mongod 8.2)

## Scenarios and presentation
A therapist's shop on Netlify keeps its bookings in Atlas's free cluster; each warm function reuses one client. A shop that outgrows one machine exports memory-records' data and imports it here. The owner backs up with `exportAll`, which memory-records or another MongoDB database imports.

## Updates and removal
Patch updates replace the files only; the documents stay in MongoDB, and the export is the records class's ndjson format, which every version reads. Removing the component leaves the database as it is; export it first to move to another records store.
