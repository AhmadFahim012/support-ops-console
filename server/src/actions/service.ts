/**
 * Guarded-action service: the ONLY code that can change orders, refunds or replacements.
 *
 *   proposeAction()  — called by the agent's tool. Validates against guardrails and records a *pending* action.
 *                      It never moves money or changes an order.
 *   approveAction()  — called by a human reviewer (HTTP route). Atomically claims the pending action and
 *                      executes it exactly once, re-checking guardrails under a row lock.
 *   rejectAction()   — called by a human reviewer. Closes the proposal without executing it.
 *
 * Exactly-once approval: the claim is a compare-and-set `UPDATE actions SET status='executing'
 * WHERE id=$1 AND status='pending'`. Postgres row-locks the action; a concurrent approver's UPDATE waits, then
 * re-evaluates the WHERE against the committed row, matches 0 rows, and gets a `conflict` with the current state.
 *
 * Exactly-once refund (even across different tickets/actions for the same order): executeAction() locks the order
 * row (SELECT … FOR UPDATE) and re-runs the guardrails; UNIQUE(refunds.order_id) backs this up at the DB level.
 */
import { and, eq, sql } from "drizzle-orm";
import { db as rootDb, type DbOrTx } from "../db/client.js";
import { actions, orders, refunds, replacements, tickets, type ActionType } from "../db/schema.js";
import { formatCents } from "../lib/money.js";
import { audit } from "./audit.js";
import { GuardrailError, PG_CHECK_VIOLATION, PG_UNIQUE_VIOLATION, pgErrorCode, pgErrorMessage } from "./errors.js";
import { evaluateAction, type GuardrailCode } from "./guardrails.js";
import { loadOrderSnapshot } from "./orders.js";

type Action = typeof actions.$inferSelect;

// -------------------------------------------------------------------------------------------------------------
// Proposal (agent side)
// -------------------------------------------------------------------------------------------------------------

export type ProposeInput = {
  ticketId: number;
  runId: number | null;
  /** The verified requester (from the ticket, never from the LLM). */
  customerId: number;
  orderId: number;
  type: ActionType;
  amountCents?: number | null;
  rationale: string;
};

export type ProposeResult =
  | { ok: true; actionId: number; type: ActionType; orderId: number; amountCents: number | null }
  | { ok: false; code: GuardrailCode | "PROPOSAL_ALREADY_PENDING"; reason: string };

export async function proposeAction(input: ProposeInput, db: DbOrTx = rootDb): Promise<ProposeResult> {
  const snapshot = await loadOrderSnapshot(db, input.orderId);
  const verdict = evaluateAction(snapshot, input.customerId, input.type, input.amountCents);
  if (!verdict.allowed) return { ok: false, code: verdict.code, reason: verdict.reason };

  try {
    const [row] = await db
      .insert(actions)
      .values({
        ticketId: input.ticketId,
        runId: input.runId,
        orderId: input.orderId,
        type: input.type,
        amountCents: verdict.amountCents,
        rationale: input.rationale,
        guardrailSnapshot: { evaluatedAt: new Date().toISOString(), verdict, order: snapshot },
        status: "pending",
      })
      .returning({ id: actions.id });
    await audit(db, {
      ticketId: input.ticketId,
      actionId: row!.id,
      actor: "agent",
      event: "action_proposed",
      details: { type: input.type, orderId: input.orderId, amountCents: verdict.amountCents },
    });
    return { ok: true, actionId: row!.id, type: input.type, orderId: input.orderId, amountCents: verdict.amountCents };
  } catch (err) {
    if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
      return {
        ok: false,
        code: "PROPOSAL_ALREADY_PENDING",
        reason: "This ticket already has an action awaiting human review; only one proposal per ticket is allowed.",
      };
    }
    throw err;
  }
}

// -------------------------------------------------------------------------------------------------------------
// Execution (only reachable through approveAction)
// -------------------------------------------------------------------------------------------------------------

/**
 * Perform the side effect of an approved action. Must run inside a transaction.
 * Locks the order row, re-evaluates guardrails against current state, then writes.
 */
async function executeAction(tx: DbOrTx, action: Action, customerId: number, actor: string): Promise<string> {
  const order = await loadOrderSnapshot(tx, action.orderId, { lock: true });
  const verdict = evaluateAction(order, customerId, action.type, action.amountCents);
  if (!verdict.allowed) throw new GuardrailError(verdict.code, verdict.reason);
  const o = order!;

  try {
    switch (action.type) {
      case "refund": {
        const amount = verdict.amountCents!;
        await tx.insert(refunds).values({
          orderId: o.id,
          paymentId: o.payment!.id,
          amountCents: amount,
          reason: action.rationale,
          actionId: action.id,
          createdBy: actor,
        });
        return `Refunded ${formatCents(amount, o.currency)} for order ${o.id}.`;
      }
      case "cancel": {
        await tx.update(orders).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(orders.id, o.id));
        if (o.payment) {
          await tx.insert(refunds).values({
            orderId: o.id,
            paymentId: o.payment.id,
            amountCents: o.payment.amountCents,
            reason: `Order cancelled before shipping. ${action.rationale}`,
            actionId: action.id,
            createdBy: actor,
          });
          return `Cancelled order ${o.id} and refunded ${formatCents(o.payment.amountCents, o.currency)}.`;
        }
        return `Cancelled order ${o.id}.`;
      }
      case "replacement": {
        await tx.insert(replacements).values({ orderId: o.id, actionId: action.id, reason: action.rationale, createdBy: actor });
        return `Replacement shipment created for order ${o.id}.`;
      }
    }
  } catch (err) {
    // Database constraints are the last line of defence; surface them as a guardrail refusal, not a 500.
    const code = pgErrorCode(err);
    if (code === PG_UNIQUE_VIOLATION || code === PG_CHECK_VIOLATION) {
      throw new GuardrailError("DB_CONSTRAINT", `Blocked by database constraint: ${pgErrorMessage(err)}`);
    }
    throw err;
  }
}

// -------------------------------------------------------------------------------------------------------------
// Review (human side)
// -------------------------------------------------------------------------------------------------------------

export type ReviewResult =
  /** This reviewer's decision was applied. */
  | { ok: true; outcome: "executed" | "rejected"; message: string; action: Action }
  /** Approved, but execution was refused because the order changed since the proposal. Nothing was written. */
  | { ok: false; outcome: "blocked"; code: GuardrailCode; message: string; action: Action }
  /** Someone else already decided this action; nothing was done. `action` is the current state. */
  | { ok: false; outcome: "conflict"; message: string; action: Action }
  | { ok: false; outcome: "not_found"; message: string };

async function currentAction(db: DbOrTx, actionId: number): Promise<Action | undefined> {
  const [row] = await db.select().from(actions).where(eq(actions.id, actionId));
  return row;
}

function conflictMessage(a: Action): string {
  const who = a.decidedBy ? ` by ${a.decidedBy}` : "";
  return `This action was already ${a.status}${who}. No changes were made.`;
}

async function bumpTicket(tx: DbOrTx, ticketId: number, status: "approved" | "rejected" | "failed", resolution: string) {
  await tx
    .update(tickets)
    .set({ status, resolution, version: sql`${tickets.version} + 1`, updatedAt: new Date() })
    .where(eq(tickets.id, ticketId));
}

export async function approveAction(
  actionId: number,
  reviewer: string,
  note?: string,
  db: typeof rootDb = rootDb,
): Promise<ReviewResult> {
  const actor = `reviewer:${reviewer}`;
  return db.transaction(async (tx) => {
    // 1. Claim (compare-and-set). Concurrent approvers serialize on the action's row lock.
    const [claimed] = await tx
      .update(actions)
      .set({ status: "executing", decidedBy: reviewer, decidedAt: new Date(), decisionNote: note ?? null })
      .where(and(eq(actions.id, actionId), eq(actions.status, "pending")))
      .returning();

    if (!claimed) {
      const current = await currentAction(tx, actionId);
      if (!current) return { ok: false, outcome: "not_found", message: `Action ${actionId} not found.` };
      return { ok: false, outcome: "conflict", message: conflictMessage(current), action: current };
    }

    const [ticket] = await tx.select().from(tickets).where(eq(tickets.id, claimed.ticketId));
    if (!ticket) throw new Error(`Ticket ${claimed.ticketId} missing for action ${claimed.id}`);

    // 2. Execute in a savepoint so a guardrail refusal rolls back only the side effects, not the decision record.
    try {
      const message = await tx.transaction((sp) => executeAction(sp, claimed, ticket.customerId, actor));
      const [done] = await tx.update(actions).set({ status: "executed" }).where(eq(actions.id, claimed.id)).returning();
      await bumpTicket(tx, ticket.id, "approved", `Approved by ${reviewer}: ${message}`);
      await audit(tx, { ticketId: ticket.id, actionId: claimed.id, actor, event: "action_executed", details: { message, note } });
      return { ok: true, outcome: "executed", message, action: done! };
    } catch (err) {
      if (!(err instanceof GuardrailError)) throw err;
      const [failed] = await tx
        .update(actions)
        .set({ status: "failed", executionError: `${err.code}: ${err.message}` })
        .where(eq(actions.id, claimed.id))
        .returning();
      await bumpTicket(tx, ticket.id, "failed", `Approval by ${reviewer} blocked: ${err.message}`);
      await audit(tx, {
        ticketId: ticket.id,
        actionId: claimed.id,
        actor,
        event: "action_blocked",
        details: { code: err.code, reason: err.message },
      });
      return { ok: false, outcome: "blocked", code: err.code, message: err.message, action: failed! };
    }
  });
}

export async function rejectAction(
  actionId: number,
  reviewer: string,
  note?: string,
  db: typeof rootDb = rootDb,
): Promise<ReviewResult> {
  const actor = `reviewer:${reviewer}`;
  return db.transaction(async (tx) => {
    const [rejected] = await tx
      .update(actions)
      .set({ status: "rejected", decidedBy: reviewer, decidedAt: new Date(), decisionNote: note ?? null })
      .where(and(eq(actions.id, actionId), eq(actions.status, "pending")))
      .returning();

    if (!rejected) {
      const current = await currentAction(tx, actionId);
      if (!current) return { ok: false, outcome: "not_found", message: `Action ${actionId} not found.` };
      return { ok: false, outcome: "conflict", message: conflictMessage(current), action: current };
    }

    const message = `Rejected by ${reviewer}${note ? `: ${note}` : "."}`;
    await bumpTicket(tx, rejected.ticketId, "rejected", message);
    await audit(tx, { ticketId: rejected.ticketId, actionId: rejected.id, actor, event: "action_rejected", details: { note } });
    return { ok: true, outcome: "rejected", message, action: rejected };
  });
}
