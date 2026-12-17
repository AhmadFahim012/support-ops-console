/**
 * Database schema.
 *
 * Money is stored as integer cents everywhere (no floats). Business invariants that must hold no matter which
 * code path writes the row (agent, reviewer, script, a future service) are enforced here as constraints, not
 * only in application code:
 *
 *  - refunds.order_id is UNIQUE            -> at most one refund per order (duplicate-refund protection)
 *  - refunds.action_id is UNIQUE           -> an approved action can produce at most one refund
 *  - refunds amount CHECK > 0              -> no zero/negative refunds
 *  - trigger refunds_amount_within_payment -> refund can never exceed what was paid (see custom migration)
 *  - one pending action per ticket         -> partial unique index on actions
 *
 * Traceability tables (tickets -> agent_runs -> agent_steps, actions, audit_events) let a reviewer reconstruct
 * every decision from the database alone.
 */
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// ---------------------------------------------------------------------------------------------------------------
// Commerce domain
// ---------------------------------------------------------------------------------------------------------------

export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  createdAt: createdAt(),
});

export const ORDER_STATUSES = ["processing", "shipped", "delivered", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const orders = pgTable(
  "orders",
  {
    // Human-facing order numbers (1001, 1002, ...). Seeded explicitly; the sequence continues after the seed.
    id: integer("id").primaryKey().generatedByDefaultAsIdentity({ startWith: 1001 }),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    status: text("status").$type<OrderStatus>().notNull(),
    totalCents: integer("total_cents").notNull(),
    currency: text("currency").notNull().default("USD"),
    placedAt: timestamp("placed_at", { withTimezone: true }).notNull().defaultNow(),
    shippedAt: timestamp("shipped_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    check("orders_status_valid", sql`${t.status} in ('processing','shipped','delivered','cancelled')`),
    check("orders_total_non_negative", sql`${t.totalCents} >= 0`),
    index("orders_customer_idx").on(t.customerId),
  ],
);

export const orderItems = pgTable(
  "order_items",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    sku: text("sku").notNull(),
    name: text("name").notNull(),
    quantity: integer("quantity").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
  },
  (t) => [
    check("order_items_quantity_positive", sql`${t.quantity} > 0`),
    check("order_items_price_non_negative", sql`${t.unitPriceCents} >= 0`),
    index("order_items_order_idx").on(t.orderId),
  ],
);

/** One captured payment per order. The refund ceiling is this amount — not the order total. */
export const payments = pgTable(
  "payments",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .unique()
      .references(() => orders.id),
    amountCents: integer("amount_cents").notNull(),
    method: text("method").notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("payments_amount_positive", sql`${t.amountCents} > 0`)],
);

/**
 * Refunds. UNIQUE(order_id) is the database-level guarantee against duplicate refunds: if two transactions race
 * to refund the same order, Postgres lets exactly one INSERT commit and the other fails with 23505.
 */
export const refunds = pgTable(
  "refunds",
  {
    id: serial("id").primaryKey(),
    orderId: integer("order_id")
      .notNull()
      .unique("refunds_one_per_order")
      .references(() => orders.id),
    paymentId: integer("payment_id")
      .notNull()
      .references(() => payments.id),
    amountCents: integer("amount_cents").notNull(),
    reason: text("reason").notNull(),
    // The approved action that produced this refund (null only for refunds written outside the console).
    actionId: integer("action_id")
      .unique("refunds_one_per_action")
      .references(() => actions.id),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [check("refunds_amount_positive", sql`${t.amountCents} > 0`)],
);

/** Replacement shipments for damaged/defective deliveries. At most one per order. */
export const replacements = pgTable("replacements", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id")
    .notNull()
    .unique("replacements_one_per_order")
    .references(() => orders.id),
  actionId: integer("action_id")
    .unique("replacements_one_per_action")
    .references(() => actions.id),
  reason: text("reason").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------------------------------------------------------
// Support workflow & traceability
// ---------------------------------------------------------------------------------------------------------------

export const TICKET_STATUSES = [
  "queued", // received, agent not started yet
  "processing", // agent run in progress
  "auto_resolved", // agent finished without needing a human (answered or declined by guardrails)
  "pending_review", // escalated: a proposed guarded action or an open question waits for a human
  "approved", // reviewer approved; action executed
  "rejected", // reviewer rejected the proposed action
  "failed", // an approved action was blocked at execution (order changed); needs attention
  "closed", // a reviewer closed an escalation that had no executable action
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** A customer support request, exactly as received. */
export const tickets = pgTable(
  "tickets",
  {
    id: serial("id").primaryKey(),
    // The authenticated requester. Tools are scoped to this customer's orders.
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id),
    message: text("message").notNull(),
    status: text("status").$type<TicketStatus>().notNull().default("queued"),
    // Short, human-readable outcome shown in the queue (e.g. "Escalated: refund of $49.99 proposed").
    resolution: text("resolution"),
    // Why a human is needed, shown in the queue. Set by code when the ticket is escalated.
    escalationReason: text("escalation_reason"),
    // Bumped on every state change; the UI uses it to detect stale views.
    version: integer("version").notNull().default(1),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "tickets_status_valid",
      sql`${t.status} in ('queued','processing','auto_resolved','pending_review','approved','rejected','failed','closed')`,
    ),
    index("tickets_status_idx").on(t.status, t.createdAt),
  ],
);

export const RUN_STATUSES = ["running", "completed", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const RUN_OUTCOMES = ["answered", "declined", "escalated"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** One execution of the agent loop for a ticket. */
export const agentRuns = pgTable(
  "agent_runs",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id")
      .notNull()
      .references(() => tickets.id),
    model: text("model").notNull(),
    status: text("status").$type<RunStatus>().notNull().default("running"),
    outcome: text("outcome").$type<RunOutcome>(),
    // The agent's own explanation of its decision, shown to reviewers.
    reasoning: text("reasoning"),
    // Reply that would be sent to the customer.
    customerReply: text("customer_reply"),
    iterations: integer("iterations").notNull().default(0),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    check("agent_runs_status_valid", sql`${t.status} in ('running','completed','failed')`),
    check("agent_runs_outcome_valid", sql`${t.outcome} is null or ${t.outcome} in ('answered','declined','escalated')`),
    index("agent_runs_ticket_idx").on(t.ticketId),
  ],
);

/**
 * Every step of a run, in order: each LLM response (with the tool calls it requested) and each tool execution
 * (arguments, result or error, latency). Enough to replay what the agent saw and did.
 */
export const agentSteps = pgTable(
  "agent_steps",
  {
    id: serial("id").primaryKey(),
    runId: integer("run_id")
      .notNull()
      .references(() => agentRuns.id),
    seq: integer("seq").notNull(),
    kind: text("kind").$type<"llm" | "tool">().notNull(),
    // llm: assistant text; tool: null
    content: text("content"),
    // tool: tool name and the exact arguments the model produced
    toolName: text("tool_name"),
    toolCallId: text("tool_call_id"),
    arguments: jsonb("arguments"),
    // tool: what was returned to the model (including structured refusals)
    result: jsonb("result"),
    ok: integer("ok"), // 1 = success, 0 = error/refusal (int keeps it trivially queryable)
    latencyMs: integer("latency_ms"),
    createdAt: createdAt(),
  },
  (t) => [
    check("agent_steps_kind_valid", sql`${t.kind} in ('llm','tool')`),
    uniqueIndex("agent_steps_run_seq_uq").on(t.runId, t.seq),
  ],
);

export const ACTION_TYPES = ["refund", "cancel", "replacement"] as const;
export type ActionType = (typeof ACTION_TYPES)[number];

export const ACTION_STATUSES = ["pending", "executing", "executed", "rejected", "failed"] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];

/**
 * A guarded action the agent proposed. The agent can only create rows here (status 'pending'); only a reviewer's
 * approval moves it to 'executed', and the conditional UPDATE on status makes that transition happen once.
 */
export const actions = pgTable(
  "actions",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id")
      .notNull()
      .references(() => tickets.id),
    runId: integer("run_id").references(() => agentRuns.id),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id),
    type: text("type").$type<ActionType>().notNull(),
    amountCents: integer("amount_cents"),
    // The agent's justification for this specific action.
    rationale: text("rationale").notNull(),
    // Guardrail evaluation at proposal time (re-evaluated at execution time).
    guardrailSnapshot: jsonb("guardrail_snapshot"),
    status: text("status").$type<ActionStatus>().notNull().default("pending"),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decisionNote: text("decision_note"),
    executionError: text("execution_error"),
    createdAt: createdAt(),
  },
  (t) => [
    check("actions_type_valid", sql`${t.type} in ('refund','cancel','replacement')`),
    check(
      "actions_status_valid",
      sql`${t.status} in ('pending','executing','executed','rejected','failed')`,
    ),
    check("actions_amount_positive", sql`${t.amountCents} is null or ${t.amountCents} > 0`),
    // A ticket can have at most one open proposal at a time.
    uniqueIndex("actions_one_pending_per_ticket")
      .on(t.ticketId)
      .where(sql`${t.status} in ('pending','executing')`),
    index("actions_status_idx").on(t.status),
  ],
);

/** Append-only log of human and system decisions (who did what, when). */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: serial("id").primaryKey(),
    ticketId: integer("ticket_id").references(() => tickets.id),
    actionId: integer("action_id").references(() => actions.id),
    actor: text("actor").notNull(), // 'agent' | 'system' | 'reviewer:<name>' | 'customer:<id>'
    event: text("event").notNull(),
    details: jsonb("details"),
    createdAt: createdAt(),
  },
  (t) => [index("audit_events_ticket_idx").on(t.ticketId, t.createdAt)],
);
