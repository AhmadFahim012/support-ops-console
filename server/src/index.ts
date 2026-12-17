import { buildApp } from "./app.js";
import { env } from "./config.js";
import { pool } from "./db/client.js";

const { app, worker } = await buildApp();

const shutdown = async () => {
  await app.close();
  await pool.end();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: env.PORT, host: "0.0.0.0" });
await worker.start();
