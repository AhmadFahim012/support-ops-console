/**
 * Agent tools.
 *
 * Design rules:
 *  - Every tool is scoped to the ticket's verified customer (ToolContext.customerId comes from the ticket row,
 *    never from the model). The model cannot read or act on another customer's order, whatever it is told.
 *  - Read tools return a minimal, purpose-built view (no internal ids beyond the order number, no other customers).
 *  - Write tools only *propose*: they call proposeAction(), which runs the guardrails and records a pending action.
 *    There is no tool that executes a refund, cancellation or replacement.
 *  - Arguments are validated with zod; invalid arguments return a structured error the model can correct.
 *  - Refusals are structured ({ ok:false, code, message }) and recorded so code (not the model) can decide whether
 *    an auto-decline is justified.
 */
import { asc, eq, inArray } from "drizzle-orm";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { z } from "zod";
import { evaluateAction } from "../actions/guardrails.js";
import { loadOrderSnapshot } from "../actions/orders.js";
import { proposeAction } from "../actions/service.js";
import { db } from "../db/client.js";
import { orderItems, orders, payments, refunds, replacements, type ActionType } from "../db/schema.js";
import { formatCents } from "../lib/money.js";

// ------------------------------------------------------------------------------------------------------------
// Run state shared between tools and the loop
// ------------------------------------------------------------------------------------------------------------

export type Proposal = { actionId: number; type: ActionType; orderId: number; amountCents: number | null };
export type Refusal = { tool: string; code: string; message: string };
export type Submission = { decision: "answered" | "declined" | "escalated"; reasoning: string; customerReply: string };

export type RunState = {
  proposals: Proposal[];
  refusals: Refusal[];
  escalations: string[];
  submission: Submission | null;
};

export const newRunState = (): RunState => ({ proposals: [], refusals: [], escalations: [], submission: null });

export type ToolContext = { ticketId: number; runId: number; customerId: number; state: RunState };

export type ToolResult = { ok: true; [k: string]: unknown } | { ok: false; code: string; message: string; [k: string]: unknown };

type ToolDef<S extends z.ZodType> = {
  name: string;
  description: string;
  schema: S;
  handler: (args: z.infer<S>, ctx: ToolContext) => Promise<ToolResult>;
};

const defineTool = <S extends z.ZodType>(t: ToolDef<S>) => t;

// ------------------------------------------------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------------------------------------------------

const orderId = z.number().int().positive().describe("The order number, e.g. 1043");
const reason = z.string().min(5).max(1000);

function refuse(ctx: ToolContext, tool: string, code: string, message: string): ToolResult {
  ctx.state.refusals.push({ tool, code, message });
  return { ok: false, code, message };
}

/** Fetch an order only if it belongs to the requester. Unknown and foreign orders are refused distinctly. */
async function ownedOrder(ctx: ToolContext, tool: string, id: number) {
  const snap = await loadOrderSnapshot(db, id);
  const verdict = evaluateAction(snap, ctx.customerId, "refund"); // ownership is checked first
  if (!verdict.allowed && (verdict.code === "ORDER_NOT_FOUND" || verdict.code === "NOT_ORDER_OWNER")) {
    const message =
      verdict.code === "ORDER_NOT_FOUND"
        ? `There is no order ${id}. Do not guess order numbers; use list_my_orders or ask the customer.`
        : `Order ${id} is not on this customer's account. You cannot view or act on it.`;
    return { snap: null, refusal: refuse(ctx, tool, verdict.code, message) };
  }
  return { snap: snap!, refusal: null };
}

// ------------------------------------------------------------------------------------------------------------
// Tools
// ------------------------------------------------------------------------------------------------------------

const listMyOrders = defineTool({
  name: "list_my_orders",
  description:
    "List the requesting customer's orders (newest first) with status, total and refund state. Use this when the customer does not give an order number or the number may be wrong.",
  schema: z.object({}),
  async handler(_args, ctx) {
    const rows = await db
      .select({ id: orders.id, status: orders.status, totalCents: orders.totalCents, placedAt: orders.placedAt })
      .from(orders)
      .where(eq(orders.customerId, ctx.customerId))
      .orderBy(asc(orders.placedAt));
    const ids = rows.map((r) => r.id);
    const refunded = ids.length
      ? new Set((await db.select({ orderId: refunds.orderId }).from(refunds).where(inArray(refunds.orderId, ids))).map((r) => r.orderId))
      : new Set<number>();
    return {
      ok: true,
      orders: rows.reverse().map((r) => ({
        order_id: r.id,
        status: r.status,
        total: formatCents(r.totalCents),
        placed_at: r.placedAt.toISOString().slice(0, 10),
        refunded: refunded.has(r.id),
      })),
    };
  },
});

const getOrder = defineTool({
  name: "get_order",
  description:
    "Get full details of one of the customer's orders: items, status and dates, amount actually paid, and any existing refund or replacement.",
  schema: z.object({ order_id: orderId }),
  async handler({ order_id }, ctx) {
    const { snap, refusal } = await ownedOrder(ctx, "get_order", order_id);
    if (refusal) return refusal;
    const [o] = await db.select().from(orders).where(eq(orders.id, order_id));
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order_id));
    const [pay] = await db.select().from(payments).where(eq(payments.orderId, order_id));
    const [rep] = await db.select().from(replacements).where(eq(replacements.orderId, order_id));
    return {
      ok: true,
      order: {
        order_id: o!.id,
        status: o!.status,
        placed_at: o!.placedAt.toISOString(),
        shipped_at: o!.shippedAt?.toISOString() ?? null,
        delivered_at: o!.deliveredAt?.toISOString() ?? null,
        cancelled_at: o!.cancelledAt?.toISOString() ?? null,
        order_total_cents: o!.totalCents,
        order_total: formatCents(o!.totalCents),
        items: items.map((i) => ({ name: i.name, sku: i.sku, quantity: i.quantity, unit_price: formatCents(i.unitPriceCents) })),
        payment: pay
          ? { amount_paid_cents: pay.amountCents, amount_paid: formatCents(pay.amountCents), method: pay.method }
          : null,
        existing_refund: snap!.refund
          ? { amount_cents: snap!.refund.amountCents, amount: formatCents(snap!.refund.amountCents) }
          : null,
        existing_replacement: rep ? { created_at: rep.createdAt.toISOString() } : null,
      },
    };
  },
});

const checkEligibility = defineTool({
  name: "check_action_eligibility",
  description:
    "Dry-run the store's policy checks for an action on an order without proposing it. Returns whether it is allowed and, if not, the exact reason.",
  schema: z.object({
    order_id: orderId,
    action: z.enum(["refund", "cancel", "replacement"]),
    amount_cents: z.number().int().positive().optional().describe("Refund amount in cents; omit for a full refund"),
  }),
  async handler({ order_id, action, amount_cents }, ctx) {
    const snap = await loadOrderSnapshot(db, order_id);
    const v = evaluateAction(snap, ctx.customerId, action, amount_cents);
    if (!v.allowed) return refuse(ctx, "check_action_eligibility", v.code, v.reason);
    return { ok: true, allowed: true, amount_cents: v.amountCents, amount: v.amountCents ? formatCents(v.amountCents) : null };
  },
});

async function propose(
  ctx: ToolContext,
  tool: string,
  type: ActionType,
  args: { order_id: number; amount_cents?: number; reason: string },
): Promise<ToolResult> {
  const res = await proposeAction({
    ticketId: ctx.ticketId,
    runId: ctx.runId,
    customerId: ctx.customerId,
    orderId: args.order_id,
    type,
    amountCents: args.amount_cents ?? null,
    rationale: args.reason,
  });
  if (!res.ok) return refuse(ctx, tool, res.code, res.reason);
  ctx.state.proposals.push({ actionId: res.actionId, type, orderId: res.orderId, amountCents: res.amountCents });
  return {
    ok: true,
    status: "pending_human_approval",
    action_id: res.actionId,
    amount: res.amountCents ? formatCents(res.amountCents) : null,
    message:
      "Proposal recorded. It has NOT been executed: a human reviewer must approve it. Tell the customer it is under review; do not say it is done.",
  };
}

const proposeRefund = defineTool({
  name: "propose_refund",
  description:
    "Propose a refund for a shipped or delivered order. Omit amount_cents for a full refund of the amount paid. Creates a request for human approval; does NOT refund.",
  schema: z.object({
    order_id: orderId,
    amount_cents: z.number().int().positive().optional().describe("Partial refund in cents; omit for full refund"),
    reason: reason.describe("Why this refund is justified, citing the customer's words and order facts"),
  }),
  handler: (args, ctx) => propose(ctx, "propose_refund", "refund", args),
});

const proposeCancellation = defineTool({
  name: "propose_cancellation",
  description:
    "Propose cancelling an order that has not shipped yet (it would also be refunded in full). Creates a request for human approval; does NOT cancel.",
  schema: z.object({ order_id: orderId, reason: reason.describe("Why the order should be cancelled") }),
  handler: (args, ctx) => propose(ctx, "propose_cancellation", "cancel", args),
});

const proposeReplacement = defineTool({
  name: "propose_replacement",
  description:
    "Propose sending a replacement for a delivered order that arrived damaged or defective. Creates a request for human approval; does NOT ship anything.",
  schema: z.object({ order_id: orderId, reason: reason.describe("What is wrong with the delivered item") }),
  handler: (args, ctx) => propose(ctx, "propose_replacement", "replacement", args),
});

const escalate = defineTool({
  name: "escalate_to_human",
  description:
    "Hand the ticket to a human reviewer when no proposal fits: ambiguous or unusual requests, policy exceptions, complaints, suspected fraud, or anything you are unsure about.",
  schema: z.object({ reason: reason.describe("What the human needs to decide and why") }),
  async handler({ reason: r }, ctx) {
    ctx.state.escalations.push(r);
    return { ok: true, status: "escalated", message: "A human reviewer will handle this ticket." };
  },
});

const submitResolution = defineTool({
  name: "submit_resolution",
  description:
    "Finish the ticket. Call exactly once, last. decision: 'answered' (informational request fully answered, nothing to do), 'declined' (request refused because a policy check failed), or 'escalated' (a proposal or a human is needed).",
  schema: z.object({
    decision: z.enum(["answered", "declined", "escalated"]),
    reasoning: z.string().min(10).max(2000).describe("Your reasoning for the human reviewer: facts checked, policy applied"),
    customer_reply: z.string().min(5).max(2000).describe("The message to send to the customer"),
  }),
  async handler({ decision, reasoning, customer_reply }, ctx) {
    ctx.state.submission = { decision, reasoning, customerReply: customer_reply };
    return { ok: true, status: "submitted" };
  },
});

export const TOOLS = [
  listMyOrders,
  getOrder,
  checkEligibility,
  proposeRefund,
  proposeCancellation,
  proposeReplacement,
  escalate,
  submitResolution,
] as const;

export const TERMINAL_TOOL = submitResolution.name;

/** OpenAI-format tool definitions, generated from the zod schemas so validation and docs never drift. */
export const TOOL_SPECS: ChatCompletionTool[] = TOOLS.map((t) => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: z.toJSONSchema(t.schema) as Record<string, unknown> },
}));

const byName = new Map<string, ToolDef<z.ZodType>>(TOOLS.map((t) => [t.name, t as unknown as ToolDef<z.ZodType>]));

/** Validate and run one tool call. Never throws for model mistakes; returns a structured error instead. */
export async function executeTool(name: string, rawArgs: string, ctx: ToolContext): Promise<{ args: unknown; result: ToolResult }> {
  const tool = byName.get(name);
  if (!tool) return { args: rawArgs, result: { ok: false, code: "UNKNOWN_TOOL", message: `No tool named ${name}.` } };

  let json: unknown;
  try {
    json = rawArgs?.trim() ? JSON.parse(rawArgs) : {};
  } catch {
    return { args: rawArgs, result: { ok: false, code: "INVALID_ARGUMENTS", message: "Arguments were not valid JSON." } };
  }
  const parsed = tool.schema.safeParse(json);
  if (!parsed.success) {
    return {
      args: json,
      result: {
        ok: false,
        code: "INVALID_ARGUMENTS",
        message: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "),
      },
    };
  }
  return { args: parsed.data, result: await tool.handler(parsed.data, ctx) };
}
