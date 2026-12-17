import type { DbOrTx } from "../db/client.js";
import { auditEvents } from "../db/schema.js";

export type AuditInput = {
  ticketId?: number | null;
  actionId?: number | null;
  actor: string;
  event: string;
  details?: Record<string, unknown>;
};

/** Append an audit event. Call inside the same transaction as the change it describes. */
export async function audit(db: DbOrTx, e: AuditInput): Promise<void> {
  await db.insert(auditEvents).values({
    ticketId: e.ticketId ?? null,
    actionId: e.actionId ?? null,
    actor: e.actor,
    event: e.event,
    details: e.details ?? null,
  });
}
