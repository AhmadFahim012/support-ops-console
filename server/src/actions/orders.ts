import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/client.js";
import { orders, payments, refunds, replacements } from "../db/schema.js";
import type { OrderSnapshot } from "./guardrails.js";

/**
 * Load everything the guardrails need about an order.
 * With `lock: true` the order row is locked (SELECT … FOR UPDATE) until the surrounding transaction ends, so
 * concurrent executions against the same order serialize and each one re-checks against committed state.
 */
export async function loadOrderSnapshot(
  db: DbOrTx,
  orderId: number,
  { lock = false }: { lock?: boolean } = {},
): Promise<OrderSnapshot | null> {
  const base = db.select().from(orders).where(eq(orders.id, orderId));
  const [order] = lock ? await base.for("update") : await base;
  if (!order) return null;

  // Sequential on purpose: inside a transaction these share one connection, which can't run queries in parallel.
  const [payment] = await db
    .select({ id: payments.id, amountCents: payments.amountCents })
    .from(payments)
    .where(eq(payments.orderId, orderId));
  const [refund] = await db
    .select({ id: refunds.id, amountCents: refunds.amountCents })
    .from(refunds)
    .where(eq(refunds.orderId, orderId));
  const [replacement] = await db
    .select({ id: replacements.id })
    .from(replacements)
    .where(eq(replacements.orderId, orderId));

  return {
    id: order.id,
    customerId: order.customerId,
    status: order.status,
    totalCents: order.totalCents,
    currency: order.currency,
    payment: payment ?? null,
    refund: refund ?? null,
    replacement: replacement ?? null,
  };
}
