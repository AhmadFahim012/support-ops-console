import Fastify from "fastify";
import { sql } from "drizzle-orm";
import { env } from "./config.js";
import { db } from "./db/client.js";
import { createLlmFromEnv, type LlmClient } from "./agent/llm.js";
import { AgentWorker } from "./agent/worker.js";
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

  app.addHook("onClose", async () => worker.stop());
  return { app, worker };
}
