import { MongoClient, Db, Collection } from "mongodb";
import { env } from "./env";

// =========================================================================
// Single shared MongoClient — one TCP connection for the entire process.
// Previously, `new MongoClient(uri)` was called inside getDb() on every
// invocation, which constructed a new client object each time. Hoisting it
// to module scope ensures both databases reuse the same connection pool.
// =========================================================================
const uri = env.MONGODB_URI;
let client: MongoClient | null = null;

async function getClient(): Promise<MongoClient> {
  if (!client) {
    client = new MongoClient(uri);
    await client.connect();
    console.log("MongoDB client connected.");
  }
  return client;
}

// =========================================================================
// ORDERFLOW DATABASE  (existing — untouched logic, bug now fixed)
// =========================================================================
let db: Db | null = null;
export async function getDb(): Promise<Db> {
  if (!db) {
    const c = await getClient();
    db = c.db(env.MONGODB_DB_NAME);
    console.log("Connected to orderflow DB.");
  }
  return db;
}

export async function getOrdersCollection(): Promise<Collection> {
  return (await getDb()).collection("orders");
}

export async function getCustomersCollection(): Promise<Collection> {
  return (await getDb()).collection("customers");
}

export async function getProductsCollection(): Promise<Collection> {
  return (await getDb()).collection("products");
}

export async function getExpensesCollection(): Promise<Collection> {
  return (await getDb()).collection("expenses");
}

export async function getUsersCollection(): Promise<Collection> {
  return (await getDb()).collection("users");
}

// =========================================================================
// BOOKINGS DATABASE  (new — separate logical DB, same MongoClient)
// =========================================================================
let bookingsDb: Db | null = null;
export async function getBookingsDb(): Promise<Db> {
  if (!bookingsDb) {
    const c = await getClient();
    bookingsDb = c.db(env.MONGODB_BOOKINGS_DB_NAME);
    console.log("Connected to bookings DB.");
  }
  return bookingsDb;
}

export async function getBookingsCollection(): Promise<Collection> {
  return (await getBookingsDb()).collection("bookings");
}

export async function getAdminsCollection(): Promise<Collection> {
  return (await getBookingsDb()).collection("admins");
}

export async function getServicesCollection(): Promise<Collection> {
  return (await getBookingsDb()).collection("services");
}
