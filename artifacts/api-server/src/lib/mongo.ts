import { AsyncLocalStorage } from "node:async_hooks";
import { MongoClient, Db, Collection } from "mongodb";
import { env } from "./env";

interface RequestDbStore {
  client: MongoClient | null;
  db: Db | null;
  bookingsDb: Db | null;
  pendingTasks: Set<Promise<unknown>>;
}

const requestDbStorage = new AsyncLocalStorage<RequestDbStore>();

export function isCloudflareWorker(): boolean {
  return (
    typeof (globalThis as any).WebSocketPair !== "undefined" ||
    (typeof navigator !== "undefined" &&
      navigator.userAgent === "Cloudflare-Workers")
  );
}

/**
 * In Cloudflare Workers, TCP sockets cannot be shared across requests.
 * Wrap each request in an AsyncLocalStorage store and close its client
 * once both the response and any tracked background tasks finish.
 */
export function runWithRequestDbContext(
  res: { once: (event: string, listener: () => void) => unknown },
  next: () => void,
) {
  if (!isCloudflareWorker()) {
    return next();
  }

  const store: RequestDbStore = {
    client: null,
    db: null,
    bookingsDb: null,
    pendingTasks: new Set(),
  };

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    const clientToClose = store.client;
    if (!clientToClose) return;
    const tasks = Array.from(store.pendingTasks);
    Promise.allSettled(tasks).finally(() => {
      clientToClose.close().catch(() => {});
    });
  };

  res.once("finish", cleanup);
  res.once("close", cleanup);

  return requestDbStorage.run(store, next);
}

/** Keep the request-scoped MongoClient open until background work finishes. */
export function trackBackgroundTask<T>(promise: Promise<T>): Promise<T> {
  const store = requestDbStorage.getStore();
  if (store) {
    store.pendingTasks.add(promise);
    promise.finally(() => {
      store.pendingTasks.delete(promise);
    });
  }
  return promise;
}

// =========================================================================
// Single shared MongoClient in Node/Vercel; per-request client in Workers.
// =========================================================================
let sharedClient: MongoClient | null = null;

async function getClient(): Promise<MongoClient> {
  const store = requestDbStorage.getStore();
  if (store) {
    if (!store.client) {
      store.client = new MongoClient(env.MONGODB_URI);
      await store.client.connect();
    }
    return store.client;
  }

  if (!sharedClient) {
    sharedClient = new MongoClient(env.MONGODB_URI);
    await sharedClient.connect();
    console.log("MongoDB client connected.");
  }
  return sharedClient;
}

// =========================================================================
// ORDERFLOW DATABASE
// =========================================================================
let sharedDb: Db | null = null;
export async function getDb(): Promise<Db> {
  const store = requestDbStorage.getStore();
  if (store) {
    if (!store.db) {
      const c = await getClient();
      store.db = c.db(env.MONGODB_DB_NAME);
    }
    return store.db;
  }

  if (!sharedDb) {
    const c = await getClient();
    sharedDb = c.db(env.MONGODB_DB_NAME);
    console.log("Connected to orderflow DB.");
  }
  return sharedDb;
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
// BOOKINGS DATABASE
// =========================================================================
let sharedBookingsDb: Db | null = null;
export async function getBookingsDb(): Promise<Db> {
  const store = requestDbStorage.getStore();
  if (store) {
    if (!store.bookingsDb) {
      const c = await getClient();
      store.bookingsDb = c.db(env.MONGODB_BOOKINGS_DB_NAME);
    }
    return store.bookingsDb;
  }

  if (!sharedBookingsDb) {
    const c = await getClient();
    sharedBookingsDb = c.db(env.MONGODB_BOOKINGS_DB_NAME);
    console.log("Connected to bookings DB.");
  }
  return sharedBookingsDb;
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
