import { openRecords } from "../implementation/server/index.ts";

// A component that keeps records takes a Records store and names its collections; it never knows which store it has.
// An application calls openRecords() without a driver: it connects with the connection string in MONGODB_URI. The tests
// pass the records class's stand-in for the MongoDB client instead.
export async function openShop(driver?: unknown): Promise<number> {
  const records = await openRecords({ driver, settings: { database: "example-shop" } });
  const services = records.collection("services");
  await services.createIndexes([{ key: { slug: 1 }, unique: true }]);
  await services.insertOne({ slug: "example-service-1", name: "Example service 1", price: 6000 });
  const count = await services.countDocuments({ price: { $gt: 0 } });
  await records.close();
  return count;
}
