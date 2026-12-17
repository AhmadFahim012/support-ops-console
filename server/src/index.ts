import Fastify from "fastify";
import { sql } from "drizzle-orm";
import { env } from "./config.js";
import { db, pool } from "./db/client.js";

const app = Fastify({ logger: { level: env.NODE_ENV === "production" ? "info" : "debug" } });

app.get("/api/health", async () => {
  await db.execute(sql`select 1`);
  return { ok: true };
});

const shutdown = async () => {
  await app.close();
  await pool.end();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: env.PORT, host: "0.0.0.0" });
