/** Read models for the console: queue rows and a full, reviewer-oriented ticket view. */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  actions,
  agentRuns,
  agentSteps,
  auditEvents,
  customers,
  orderItems,
  orders,
  payments,
  refunds,
  replacements,
  tickets,
  type TicketStatus,
} from "../db/schema.js";

export async function listCustomers() {
  return db.select({ id: customers.id, email: customers.email, name: customers.name }).from(customers).orderBy(asc(customers.id));
}

export async function listTickets(filter?: { statuses?: TicketStatus[] }) {
  const latestAction = db
    .selectDistinctOn([actions.ticketId], {
      ticketId: actions.ticketId,
      id: actions.id,
      type: actions.type,
      orderId: actions.orderId,
      amountCents: actions.amountCents,
      status: actions.status,
      decidedBy: actions.decidedBy,
    })
    .from(actions)
    .orderBy(actions.ticketId, desc(actions.id))
    .as("la");

  const rows = await db
    .select({
      id: tickets.id,
      status: tickets.status,
      message: tickets.message,
      resolution: tickets.resolution,
      escalationReason: tickets.escalationReason,
      version: tickets.version,
      createdAt: tickets.createdAt,
      updatedAt: tickets.updatedAt,
      customer: { id: customers.id, name: customers.name, email: customers.email },
      action: {
        id: latestAction.id,
        type: latestAction.type,
        orderId: latestAction.orderId,
        amountCents: latestAction.amountCents,
        status: latestAction.status,
        decidedBy: latestAction.decidedBy,
      },
    })
    .from(tickets)
    .innerJoin(customers, eq(customers.id, tickets.customerId))
    .leftJoin(latestAction, eq(latestAction.ticketId, tickets.id))
    .where(filter?.statuses?.length ? inArray(tickets.status, filter.statuses) : undefined)
    .orderBy(desc(tickets.createdAt))
    .limit(200);

  return rows.map((r) => ({ ...r, action: r.action?.id ? r.action : null }));
}

/** Current state of an order, as a reviewer needs to see it. */
export async function getOrderView(orderId: number) {
  const [o] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!o) return null;
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  const [payment] = await db.select().from(payments).where(eq(payments.orderId, orderId));
  const [refund] = await db.select().from(refunds).where(eq(refunds.orderId, orderId));
  const [replacement] = await db.select().from(replacements).where(eq(replacements.orderId, orderId));
  const [owner] = await db.select({ id: customers.id, name: customers.name, email: customers.email }).from(customers).where(eq(customers.id, o.customerId));
  return { ...o, owner: owner ?? null, items, payment: payment ?? null, refund: refund ?? null, replacement: replacement ?? null };
}

export async function getTicketDetail(ticketId: number) {
  const [row] = await db
    .select({ ticket: tickets, customer: { id: customers.id, name: customers.name, email: customers.email } })
    .from(tickets)
    .innerJoin(customers, eq(customers.id, tickets.customerId))
    .where(eq(tickets.id, ticketId));
  if (!row) return null;

  const runs = await db.select().from(agentRuns).where(eq(agentRuns.ticketId, ticketId)).orderBy(asc(agentRuns.id));
  const steps = runs.length
    ? await db.select().from(agentSteps).where(inArray(agentSteps.runId, runs.map((r) => r.id))).orderBy(asc(agentSteps.runId), asc(agentSteps.seq))
    : [];
  const acts = await db.select().from(actions).where(eq(actions.ticketId, ticketId)).orderBy(asc(actions.id));
  const events = await db.select().from(auditEvents).where(eq(auditEvents.ticketId, ticketId)).orderBy(asc(auditEvents.id));

  // Orders the reviewer should see: those with proposed actions, plus the requester's orders the agent looked at.
  const ids = new Set<number>(acts.map((a) => a.orderId));
  for (const s of steps) {
    const id = (s.arguments as { order_id?: unknown } | null)?.order_id;
    if (s.kind === "tool" && typeof id === "number") ids.add(id);
  }
  const orderViews = (await Promise.all([...ids].map(getOrderView))).filter((o) => o !== null);
  // Only the requester's own orders are shown in full; a foreign order is flagged without exposing its contents.
  const relatedOrders = orderViews.map((o) =>
    o.customerId === row.customer.id ? { ...o, foreign: false as const } : { id: o.id, foreign: true as const, owner: o.owner },
  );

  // Other open proposals on the same orders (e.g. a duplicate ticket) — a reviewer should know before approving.
  const orderIds = acts.map((a) => a.orderId);
  const competing = orderIds.length
    ? await db
        .select({ id: actions.id, ticketId: actions.ticketId, orderId: actions.orderId, type: actions.type, status: actions.status })
        .from(actions)
        .where(and(inArray(actions.orderId, orderIds), eq(actions.status, "pending"), sql`${actions.ticketId} <> ${ticketId}`))
    : [];

  return {
    ticket: row.ticket,
    customer: row.customer,
    runs: runs.map((r) => ({ ...r, steps: steps.filter((s) => s.runId === r.id) })),
    actions: acts,
    relatedOrders,
    competingActions: competing,
    events,
  };
}
