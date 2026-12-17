/**
 * Reviewer endpoints. Approval is the only path that executes a guarded action.
 *
 * Every response — success or not — includes the ticket's current detail, so the UI always renders the truth:
 *   200 executed / rejected / closed
 *   409 conflict (someone else already decided) or stale (you were looking at an older version)
 *   422 blocked  (approved, but guardrails refused at execution because the order changed)
 */
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { approveAction, closeEscalation, rejectAction, type ReviewResult } from "../actions/service.js";
import { db } from "../db/client.js";
import { actions } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { publishTicketChanged, subscribe } from "../events.js";
import { getTicketDetail } from "../tickets/queries.js";

const Reviewer = z.string().trim().min(1).max(40);
const Decision = z.object({
  reviewer: Reviewer,
  note: z.string().trim().max(1000).optional(),
  expectedVersion: z.number().int().positive().optional(),
});
const Close = Decision.extend({ note: z.string().trim().min(3).max(1000) });
const IdParam = z.object({ id: z.coerce.number().int().positive() });

const httpStatus = (r: ReviewResult) =>
  r.ok ? 200 : r.outcome === "not_found" ? 404 : r.outcome === "blocked" ? 422 : 409;

export async function reviewRoutes(app: FastifyInstance) {
  async function respond(reply: FastifyReply, ticketId: number | undefined, status: number, body: Record<string, unknown>) {
    if (ticketId !== undefined) publishTicketChanged(ticketId);
    const ticket = ticketId !== undefined ? await getTicketDetail(ticketId) : null;
    return reply.code(status).send({ ...body, ticket });
  }

  async function ticketIdOf(actionId: number) {
    const [a] = await db.select({ ticketId: actions.ticketId }).from(actions).where(eq(actions.id, actionId));
    return a?.ticketId;
  }

  for (const [path, fn] of [
    ["approve", approveAction],
    ["reject", rejectAction],
  ] as const) {
    app.post(`/api/actions/:id/${path}`, async (req, reply) => {
      const p = IdParam.safeParse(req.params);
      const b = Decision.safeParse(req.body);
      if (!p.success || !b.success) return reply.code(400).send({ error: "invalid_request" });
      const result = await fn(p.data.id, b.data.reviewer, b.data.note, b.data.expectedVersion);
      req.log.info({ actionId: p.data.id, reviewer: b.data.reviewer, outcome: result.outcome }, `review ${path}`);
      const { action: _a, ...rest } = result as ReviewResult & { action?: unknown };
      return respond(reply, await ticketIdOf(p.data.id), httpStatus(result), rest);
    });
  }

  app.post("/api/tickets/:id/close", async (req, reply) => {
    const p = IdParam.safeParse(req.params);
    const b = Close.safeParse(req.body);
    if (!p.success || !b.success) return reply.code(400).send({ error: "invalid_request", message: "A note is required to close." });
    const result = await closeEscalation(p.data.id, b.data.reviewer, b.data.note, b.data.expectedVersion);
    const status = result.ok ? 200 : result.outcome === "not_found" ? 404 : 409;
    return respond(reply, p.data.id, status, result.ok ? { ok: true, outcome: "closed", message: result.message } : result);
  });

  /** Server-Sent Events: ticket change notifications for live queues. */
  app.get("/api/events", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    const unsubscribe = subscribe((e) => res.write(`data: ${JSON.stringify(e)}\n\n`));
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
}
