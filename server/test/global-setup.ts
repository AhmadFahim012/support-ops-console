/** Creates the test database if needed and applies migrations once per test run. */
import pg from "pg";
import { TEST_DATABASE_URL } from "../vitest.config.js";

export default async function setup(): Promise<void> {
  const url = new URL(TEST_DATABASE_URL);
  const dbName = url.pathname.slice(1);
  const admin = new URL(TEST_DATABASE_URL);
  admin.pathname = "/postgres";

  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  const exists = await client.query("select 1 from pg_database where datname = $1", [dbName]);
  if (exists.rowCount === 0) await client.query(`create database "${dbName}"`);
  await client.end();

  process.env.DATABASE_URL = TEST_DATABASE_URL;
  const { runMigrations } = await import("../src/db/migrate.js");
  const { pool } = await import("../src/db/client.js");
  await runMigrations();
  await pool.end();
}
