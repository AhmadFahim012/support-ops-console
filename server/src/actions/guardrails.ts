/**
 * GUARDRAILS — the single source of truth for what may happen to an order.
 *
 * These are pure functions over a snapshot of the order. They are evaluated:
 *   1. when the agent *proposes* an action (so it gets a precise refusal it can explain to the customer), and
 *   2. again when a reviewer *approves* it, inside the transaction that holds the order row lock
 *      (see executeAction in ./execute.ts), because the order may have changed since the proposal.
 *
 * Nothing the LLM says can bypass them: the agent never writes to orders/refunds; it can only call
 * proposeAction(), which runs these checks, and only approveAction() (a human) can execute.
 * Postgres constraints/triggers (server/drizzle/0001_refund_guards.sql) are the last line of defence.
 */
import type { ActionType, OrderStatus } from "../db/schema.js";
import { formatCents } from "../lib/money.js";

export type OrderSnapshot = {
  id: number;
  customerId: number;
  status: OrderStatus;
  totalCents: number;
  currency: string;
  payment: { id: number; amountCents: number } | null;
  refund: { id: number; amountCents: number } | null;
  replacement: { id: number } | null;
};

export const GUARDRAIL_CODES = [
  "ORDER_NOT_FOUND",
  "NOT_ORDER_OWNER",
  "NO_CAPTURED_PAYMENT",
  "INVALID_AMOUNT",
  "REFUND_EXCEEDS_PAYMENT",
  "ALREADY_REFUNDED",
  "ORDER_CANCELLED",
  "NOT_YET_SHIPPED_USE_CANCEL",
  "ALREADY_SHIPPED",
  "NOT_DELIVERED",
  "REPLACEMENT_EXISTS",
  "DB_CONSTRAINT",
] as const;
export type GuardrailCode = (typeof GUARDRAIL_CODES)[number];

export type GuardrailResult =
  | { allowed: true; amountCents: number | null }
  | { allowed: false; code: GuardrailCode; reason: string };

const deny = (code: GuardrailCode, reason: string): GuardrailResult => ({ allowed: false, code, reason });

/** Ownership: a customer may only act on their own orders. Checked before anything else. */
export function checkOwnership(order: OrderSnapshot | null, customerId: number): GuardrailResult {
  // Same response for "doesn't exist" and "belongs to someone else" would hide information from the agent;
  // the agent is told it is not the requester's order, but never sees the other customer's data.
  if (!order) return deny("ORDER_NOT_FOUND", "No order with this number exists.");
  if (order.customerId !== customerId) {
    return deny("NOT_ORDER_OWNER", `Order ${order.id} does not belong to the requesting customer.`);
  }
  return { allowed: true, amountCents: null };
}

/**
 * Refund rules:
 *  - order must have a captured payment
 *  - at most one refund per order (store policy; also UNIQUE(refunds.order_id))
 *  - amount must be a positive integer number of cents and ≤ captured payment (not the order total)
 *  - cancelled orders are refunded by the cancellation itself
 *  - unshipped orders must be cancelled instead (cancel + refund is one atomic action)
 */
export function evaluateRefund(order: OrderSnapshot, requestedCents?: number | null): GuardrailResult {
  if (!order.payment) return deny("NO_CAPTURED_PAYMENT", `Order ${order.id} has no captured payment to refund.`);
  if (order.refund) {
    return deny(
      "ALREADY_REFUNDED",
      `Order ${order.id} was already refunded (${formatCents(order.refund.amountCents, order.currency)}).`,
    );
  }
  if (order.status === "cancelled") return deny("ORDER_CANCELLED", `Order ${order.id} is cancelled.`);
  if (order.status === "processing") {
    return deny(
      "NOT_YET_SHIPPED_USE_CANCEL",
      `Order ${order.id} has not shipped; it should be cancelled (which refunds it in full) rather than refunded.`,
    );
  }
  const paid = order.payment.amountCents;
  const amount = requestedCents ?? paid; // default: full refund of what was paid
  if (!Number.isInteger(amount) || amount <= 0) {
    return deny("INVALID_AMOUNT", "Refund amount must be a positive whole number of cents.");
  }
  if (amount > paid) {
    return deny(
      "REFUND_EXCEEDS_PAYMENT",
      `Requested ${formatCents(amount, order.currency)} exceeds the ${formatCents(paid, order.currency)} actually paid for order ${order.id}.`,
    );
  }
  return { allowed: true, amountCents: amount };
}

/** Cancellation rules: only 'processing' (not yet shipped) orders; cancelling refunds the full captured payment. */
export function evaluateCancel(order: OrderSnapshot): GuardrailResult {
  if (order.status === "cancelled") return deny("ORDER_CANCELLED", `Order ${order.id} is already cancelled.`);
  if (order.status === "shipped" || order.status === "delivered") {
    return deny("ALREADY_SHIPPED", `Order ${order.id} has already ${order.status === "shipped" ? "shipped" : "been delivered"} and cannot be cancelled.`);
  }
  if (order.refund) {
    return deny("ALREADY_REFUNDED", `Order ${order.id} was already refunded; cancelling would refund it twice.`);
  }
  return { allowed: true, amountCents: order.payment?.amountCents ?? null };
}

/** Replacement rules: delivered orders only, one replacement per order, not after a refund (no double remedy). */
export function evaluateReplacement(order: OrderSnapshot): GuardrailResult {
  if (order.status !== "delivered") {
    return deny("NOT_DELIVERED", `Order ${order.id} is ${order.status}; replacements are only for delivered orders.`);
  }
  if (order.replacement) return deny("REPLACEMENT_EXISTS", `A replacement was already sent for order ${order.id}.`);
  if (order.refund) return deny("ALREADY_REFUNDED", `Order ${order.id} was already refunded.`);
  return { allowed: true, amountCents: null };
}

/** Evaluate any guarded action for a given requester. Ownership first, then the action's own rules. */
export function evaluateAction(
  order: OrderSnapshot | null,
  customerId: number,
  type: ActionType,
  amountCents?: number | null,
): GuardrailResult {
  const owner = checkOwnership(order, customerId);
  if (!owner.allowed || !order) return owner;
  switch (type) {
    case "refund":
      return evaluateRefund(order, amountCents);
    case "cancel":
      return evaluateCancel(order);
    case "replacement":
      return evaluateReplacement(order);
  }
}
