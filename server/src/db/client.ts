import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { env } from "../config.js";
import * as schema from "./schema.js";

// Managed providers (Neon) require TLS; local Docker does not.
const needsSsl = /sslmode=require|neon\.tech/.test(env.DATABASE_URL);

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  ssl: needsSsl ? { rejectUnauthorized: true } : undefined,
});

export const db = drizzle(pool, { schema });
export type Db = typeof db;
/** Either the root db or a transaction handle — services accept both so they compose inside transactions. */
export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
