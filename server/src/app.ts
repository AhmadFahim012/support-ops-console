import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { env } from "./config.js";
import { db } from "./db/client.js";
import { createLlmFromEnv, type LlmClient } from "./agent/llm.js";
import { AgentWorker } from "./agent/worker.js";
import { inspectRoutes } from "./routes/inspect.js";
import { reviewRoutes } from "./routes/review.js";
import { ticketRoutes } from "./routes/tickets.js";

export async function buildApp({ llm = createLlmFromEnv() }: { llm?: LlmClient | null } = {}) {
  const app = Fastify({
    logger: env.NODE_ENV === "test" ? false : { level: env.NODE_ENV === "production" ? "info" : "debug" },
  });

  const worker = new AgentWorker(llm, app.log);
  if (!llm) app.log.warn("LLM not configured: new tickets will be escalated to humans without an agent run");

  app.get("/api/health", async () => {
    await db.execute(sql`select 1`);
    return { ok: true, llm: llm ? llm.model : null };
  });

  await app.register(ticketRoutes, { worker });
  await app.register(reviewRoutes);
  await app.register(inspectRoutes);

  // Production: serve the built console from the same origin (no CORS, one deployable unit).
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    // SPA fallback only for page routes; a missing asset (/assets/x.js) must 404, not return HTML.
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split("?")[0] ?? "";
      const isPage = req.method === "GET" && !path.startsWith("/api/") && !/\.[a-z0-9]+$/i.test(path);
      return isPage ? reply.sendFile("index.html") : reply.code(404).send({ error: "not_found" });
    });
  }

  app.addHook("onClose", async () => worker.stop());
  return { app, worker };
}
