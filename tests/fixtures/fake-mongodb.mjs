// Stands in for the mongodb package in tests/web.test.ts: a MongoClient over the records class's driver stand-in. A host
// name starting with "unreachable" fails to connect; a connection string without the mongodb scheme fails to parse.
import { createDriver } from './driver.mjs';

export const clients = [];

export class MongoClient {
  constructor(uri, options = {}) {
    if (!/^mongodb(\+srv)?:\/\//.test(uri)) {
      const error = new Error('Invalid scheme, expected connection string to start with "mongodb://" or "mongodb+srv://"');
      error.name = 'MongoParseError';
      throw error;
    }
    this.uri = uri;
    this.options = options;
    this.connects = 0;
    this.closes = 0;
    this.driver = createDriver();
    clients.push(this);
  }

  async connect() {
    this.connects++;
    if (new URL(this.uri.replace(/^mongodb(\+srv)?:/, 'http:')).hostname.startsWith('unreachable')) {
      const error = new Error('Server selection timed out after 30000 ms');
      error.name = 'MongoServerSelectionError';
      throw error;
    }
    return this;
  }

  db(name) {
    return this.driver.db(name);
  }

  async close() {
    this.closes++;
  }
}
