/** API shapes (mirrors server/src/tickets/queries.ts and routes). */

export type TicketStatus =
  | "queued"
  | "processing"
  | "auto_resolved"
  | "pending_review"
  | "approved"
  | "rejected"
  | "failed"
  | "closed";

export type ActionType = "refund" | "cancel" | "replacement";
export type ActionStatus = "pending" | "executing" | "executed" | "rejected" | "failed";

export type Customer = { id: number; name: string; email: string };

export type QueueRow = {
  id: number;
  status: TicketStatus;
  message: string;
  resolution: string | null;
  escalationReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  customer: Customer;
  action: {
    id: number;
    type: ActionType;
    orderId: number;
    amountCents: number | null;
    status: ActionStatus;
    decidedBy: string | null;
  } | null;
};

export type Ticket = {
  id: number;
  customerId: number;
  message: string;
  status: TicketStatus;
  resolution: string | null;
  escalationReason: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type Step = {
  id: number;
  seq: number;
  kind: "llm" | "tool";
  content: string | null;
  toolName: string | null;
  arguments: unknown;
  result: Record<string, unknown> | null;
  ok: number | null;
  latencyMs: number | null;
  createdAt: string;
};

export type Run = {
  id: number;
  model: string;
  status: "running" | "completed" | "failed";
  outcome: "answered" | "declined" | "escalated" | null;
  reasoning: string | null;
  customerReply: string | null;
  iterations: number;
  promptTokens: number;
  completionTokens: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  steps: Step[];
};

export type Action = {
  id: number;
  ticketId: number;
  runId: number | null;
  orderId: number;
  type: ActionType;
  amountCents: number | null;
  rationale: string;
  status: ActionStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  executionError: string | null;
  createdAt: string;
};

export type OrderView = {
  id: number;
  foreign: false;
  customerId: number;
  status: "processing" | "shipped" | "delivered" | "cancelled";
  totalCents: number;
  currency: string;
  placedAt: string;
  shippedAt: string | null;
  deliveredAt: string | null;
  cancelledAt: string | null;
  owner: Customer | null;
  items: { id: number; sku: string; name: string; quantity: number; unitPriceCents: number }[];
  payment: { id: number; amountCents: number; method: string; capturedAt: string } | null;
  refund: { id: number; amountCents: number; reason: string; createdBy: string; createdAt: string } | null;
  replacement: { id: number; reason: string; createdBy: string; createdAt: string } | null;
};

export type ForeignOrder = { id: number; foreign: true; owner: Customer | null };

export type AuditEvent = { id: number; actor: string; event: string; details: Record<string, unknown> | null; createdAt: string };

export type TicketDetail = {
  ticket: Ticket;
  customer: Customer;
  runs: Run[];
  actions: Action[];
  relatedOrders: (OrderView | ForeignOrder)[];
  competingActions: { id: number; ticketId: number; orderId: number; type: ActionType; status: ActionStatus }[];
  events: AuditEvent[];
};

export type DecisionResponse = {
  ok: boolean;
  outcome: "executed" | "rejected" | "closed" | "blocked" | "conflict" | "stale" | "has_pending_action" | "not_found";
  message: string;
  code?: string;
  ticket: TicketDetail | null;
};
