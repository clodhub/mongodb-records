# MongoDB records instructions

## For the agent
Select this component for the records slot when the shop runs on a serverless host (Netlify, Vercel) or the owner wants MongoDB; the recipe's records job chooses among its profiles atlas-free, atlas-flex, atlas-dedicated and own-hardware by the scale answer. Leave `database` at the recipe's value and `uriVariable` at `MONGODB_URI`, and set `uri` from the database reference question. Connect the provided `records` to every component that requires it. The application's package.json must list `mongodb` 7, and Next.js must keep it external (`serverExternalPackages: ['mongodb']`).

- Select package `pkg:clod/com.clodhub/mongodb-records` version `0.1.0`.
- Settings to configure:
  - `database` (string, slug; optional; default `shop`)
  - `uri` (string, identifier; optional; secret, supplied only by reference)
  - `uriVariable` (string, environment; optional; default `MONGODB_URI`)
- Connect the provided `records` (com.clodhub/records 1.0.0) to the consumer that needs it.
- Secrets are given by reference (`secretRef`) only, never by value.

## For the developer
Create the database: an Atlas cluster (https://www.mongodb.com/cloud/atlas/register) with a database user and network access for the host, or `mongod` on the owner's machine. Put its connection string in the environment variable `uriVariable` names (`MONGODB_URI`), in the hosting provider's environment settings and never in the repository. On a serverless host every warm function keeps its own client: add `maxPoolSize=10` (or lower) to the connection string to stay within the cluster's connections. On Atlas, keep `database` to 38 characters. To move from memory-records, `exportAll()` there and `importAll()` here (and the reverse to move back). To bring data from a database the source wrote, open this store on it and `exportAll()`: its ObjectId values come out as their hexadecimal text, which `importAll()` takes into a new database.

## How to check
From the component directory:

- `node --test tests/web.test.ts` (web, required-local; tools: node 26.5)
- `node --test tests/mongodb/mongodb.test.ts` (mongodb, platform; tools: node 26.5, npm 11.17, mongod 8.2): first run `npm ci --ignore-scripts --no-audit --no-fund` in `tests/mongodb` (network); the suite starts `mongod` from PATH (or the binary the `MONGOD` variable names) on a free port with a temporary data folder, and stops it at the end.
- In a deployed shop, `openRecords()` rejects with `not-configured` when the connection string is missing or unreadable or the `mongodb` package is not installed, and with `unavailable` when MongoDB cannot be reached.
- `python3 -m clod review <digest> --store STORE --policy POLICY --trusted --allow-network` runs the packaged checks.
