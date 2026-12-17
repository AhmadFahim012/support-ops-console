/**
 * Demo-support endpoints for graders of the deployed app.
 *
 *   GET  /api/db/tables        row counts per table
 *   GET  /api/db/:table        newest rows of one table, raw column names (read-only, whitelisted)
 *   POST /api/demo/reset       wipe all data and re-seed (demo data only; confirmation required)
 *
 * The database itself is private; these give read-only visibility of exactly what the brief asks reviewers to
 * inspect (e.g. the refunds table after firing concurrent approvals).
 */
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { db } from "../db/client.js";
import { seed } from "../db/seed.js";
import { publishReset } from "../events.js";

export const INSPECTABLE_TABLES = [
  "refunds",
  "actions",
  "tickets",
  "agent_runs",
  "agent_steps",
  "audit_events",
  "orders",
  "payments",
  "replacements",
  "customers",
] as const;

const TableParam = z.object({ table: z.enum(INSPECTABLE_TABLES) });
const Reset = z.object({ confirm: z.literal("RESET"), reviewer: z.string().trim().min(1).max(40) });

const RESET_COOLDOWN_MS = 5_000;
let lastReset = 0;

export async function inspectRoutes(app: FastifyInstance) {
  app.get("/api/db/tables", async () => {
    const counts = await Promise.all(
      INSPECTABLE_TABLES.map(async (t) => {
        const r = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM ${sql.identifier(t)}`);
        return { table: t, rows: r.rows[0]?.n ?? 0 };
      }),
    );
    return counts;
  });

  app.get("/api/db/:table", async (req, reply) => {
    const p = TableParam.safeParse(req.params);
    if (!p.success) return reply.code(404).send({ error: "unknown_table", tables: INSPECTABLE_TABLES });
    // Table name comes from a fixed whitelist and is quoted as an identifier.
    const r = await db.execute(sql`SELECT * FROM ${sql.identifier(p.data.table)} ORDER BY id DESC LIMIT 200`);
    return { table: p.data.table, columns: r.fields.map((f) => f.name), rows: r.rows };
  });

  app.post("/api/demo/reset", async (req, reply) => {
    const b = Reset.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "confirmation_required", message: 'Send { "confirm": "RESET", "reviewer": "<name>" }.' });
    if (Date.now() - lastReset < RESET_COOLDOWN_MS) return reply.code(429).send({ error: "too_soon", message: "Reset just happened; try again in a few seconds." });
    lastReset = Date.now();

    await seed({ reset: true });
    await db.execute(sql`INSERT INTO audit_events (actor, event, details) VALUES (${`reviewer:${b.data.reviewer}`}, 'demo_reset', '{}'::jsonb)`);
    req.log.warn({ reviewer: b.data.reviewer }, "demo data reset");
    publishReset();
    return { ok: true };
  });
}
