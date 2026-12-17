/**
 * Postgres-backed work queue for agent runs.
 *
 * Tickets are the queue: status 'queued' -> 'processing' is claimed with
 *   UPDATE … WHERE id = (SELECT id … FOR UPDATE SKIP LOCKED LIMIT 1)
 * so any number of workers (or app instances) can poll without double-processing a ticket. HTTP requests return
 * immediately; runs survive slow LLM calls; a crash leaves the ticket in 'processing', which recoverStale() re-queues
 * once its lease expires. In production this would be a dedicated queue (see ARCHITECTURE.md, Build vs Buy).
 */
import { sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { audit } from "../actions/audit.js";
import { db } from "../db/client.js";
import { publishTicketChanged } from "../events.js";
import type { LlmClient } from "./llm.js";
import { runAgentForTicket } from "./runner.js";

const LEASE_MINUTES = 5;

export async function claimNextTicket(): Promise<number | null> {
  const res = await db.execute<{ id: number }>(sql`
    UPDATE tickets SET status = 'processing', version = version + 1, updated_at = now()
    WHERE id = (
      SELECT id FROM tickets WHERE status = 'queued' ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    RETURNING id`);
  return res.rows[0]?.id ?? null;
}

/** Re-queue tickets whose run was interrupted (process crash/redeploy) and mark those runs failed. */
export async function recoverStale(): Promise<number> {
  return db.transaction(async (tx) => {
    const stale = await tx.execute<{ id: number }>(sql`
      UPDATE tickets SET status = 'queued', version = version + 1, updated_at = now()
      WHERE status = 'processing' AND updated_at < now() - make_interval(mins => ${LEASE_MINUTES})
      RETURNING id`);
    for (const { id } of stale.rows) {
      await tx.execute(sql`
        UPDATE agent_runs SET status = 'failed', error = 'Interrupted (worker restarted); ticket re-queued', finished_at = now()
        WHERE ticket_id = ${id} AND status = 'running'`);
      await audit(tx, { ticketId: id, actor: "system", event: "run_interrupted_requeued" });
    }
    return stale.rows.length;
  });
}

export class AgentWorker {
  private active = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private ticking = false;

  constructor(
    private readonly llm: LlmClient | null,
    private readonly log: FastifyBaseLogger,
    private readonly opts = { concurrency: 3, pollMs: 2000 },
  ) {}

  async start(): Promise<void> {
    const recovered = await recoverStale();
    if (recovered) this.log.warn({ recovered }, "re-queued interrupted tickets");
    this.timer = setInterval(() => void this.tick(), this.opts.pollMs);
    void this.tick();
  }

  /** Called when a ticket is created so it starts immediately instead of on the next poll. */
  notify(): void {
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      while (this.active < this.opts.concurrency && !this.stopped) {
        const id = await claimNextTicket();
        if (id === null) break;
        this.active++;
        publishTicketChanged(id);
        void this.process(id).finally(() => {
          this.active--;
          void this.tick();
        });
      }
    } catch (err) {
      this.log.error({ err }, "worker tick failed");
    } finally {
      this.ticking = false;
    }
  }

  private async process(ticketId: number): Promise<void> {
    const t0 = Date.now();
    try {
      const r = await runAgentForTicket(ticketId, this.llm);
      this.log.info({ ticketId, ...r, ms: Date.now() - t0 }, "agent run finished");
    } catch (err) {
      // Infrastructure failure (e.g. DB). Never leave a ticket stuck: hand it to a human.
      this.log.error({ err, ticketId }, "agent run crashed; escalating");
      await db
        .execute(sql`
          UPDATE tickets SET status = 'pending_review', version = version + 1, updated_at = now(),
            escalation_reason = ${`Agent crashed: ${err instanceof Error ? err.message : String(err)}`},
            resolution = 'Escalated: agent crashed'
          WHERE id = ${ticketId} AND status = 'processing'`)
        .catch((e) => this.log.error({ err: e, ticketId }, "failed to escalate crashed ticket"));
    } finally {
      publishTicketChanged(ticketId);
    }
  }
}
