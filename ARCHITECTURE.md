# Architecture — Support Operations Console

One TypeScript service (Fastify) runs the API, the agent worker and serves the React console; PostgreSQL holds all
state. The guiding rule from the brief — *a wrong refund or cancellation is far worse than escalating too often* —
shapes one decision above all others: **the agent can only propose; money and order state change only when a
human approves, and every rule is enforced in code and in the database, never only in the prompt.**

```
customer request ─▶ POST /api/tickets ─▶ tickets (queued)
                                             │  worker claims (FOR UPDATE SKIP LOCKED)
                                             ▼
                     agent loop: LLM ⇄ tools (scoped to the requester; write tools only *propose*)
                                             │  every LLM response + tool call ─▶ agent_steps
                                             ▼
                     decideOutcome() in code ─▶ auto_resolved | pending_review (+ escalation_reason)
                                             │
reviewer console ◀── SSE change events ──────┤
   Approve ─▶ approveAction(): claim (compare-and-set) ─▶ lock order ─▶ re-check guardrails ─▶ write refund/cancel
```

## 1. Agent boundary

| The agent may, autonomously | Requires human approval |
|---|---|
| Read the requester's own orders | Refunds (full or partial) |
| Answer informational questions (order status) | Cancellations (which also refund the payment) |
| Decline a request **that a policy check actually refused** | Replacement shipments |
| Propose an action; escalate to a human | Closing an escalation without an action |

"Executed automatically" therefore means *resolved without side effects*. No path lets the model move money.

**How this is enforced in code, not in the prompt**

1. **No execute tool exists.** The agent's write tools (`propose_refund`, `propose_cancellation`,
   `propose_replacement`) call [`proposeAction`](server/src/actions/service.ts#L47), which validates and inserts a
   row in `actions` with status `pending`. The only code that writes `refunds`, `replacements` or cancels an order is
   [`executeAction`](server/src/actions/service.ts#L94), reachable only from
   [`approveAction`](server/src/actions/service.ts#L185), which only the reviewer HTTP route calls.
2. **The ticket's outcome is decided by code.** [`decideOutcome`](server/src/agent/outcome.ts#L26) derives the status
   from what actually happened in the run: any pending proposal, explicit escalation, error, loop limit, or a
   "declined" with no real policy refusal → `pending_review`. The model's `submit_resolution` is an input, not
   the authority — a model claiming "answered" after proposing a refund is still escalated (tested).
3. **Guardrails run twice.** [`guardrails.ts`](server/src/actions/guardrails.ts) holds the rules as pure functions:
   [ownership](server/src/actions/guardrails.ts#L50), [refund ≤ captured payment, one refund per order, no refund
   of unshipped/cancelled orders](server/src/actions/guardrails.ts#L68), [no cancel after shipping](server/src/actions/guardrails.ts#L98),
   [replacement rules](server/src/actions/guardrails.ts#L110). They run at proposal time (so the agent gets a precise
   refusal to explain) and again at approval time under the order's row lock
   ([`service.ts#L95`](server/src/actions/service.ts#L95)), because the order may have changed in between.
4. **The database is the last line of defence** ([`0001_refund_guards.sql`](server/drizzle/0001_refund_guards.sql),
   [`schema.ts`](server/src/db/schema.ts#L114)): `UNIQUE(refunds.order_id)`, `CHECK(amount_cents > 0)`, a trigger
   rejecting refunds above the captured payment or against another order's payment, and a trigger forbidding
   `shipped/delivered → cancelled`. These hold even for a manual SQL session.

**Concurrency.** *Double approval:* the claim is `UPDATE actions SET status='executing' WHERE id=$1 AND
status='pending'` ([`service.ts#L206`](server/src/actions/service.ts#L206)). Postgres row-locks the action; a
concurrent approver's UPDATE waits, re-evaluates the predicate against the committed row, matches nothing, and
receives `409 conflict` plus the current ticket. The reviewer also sends the ticket `version` they were looking at;
if it changed, the approval is refused as `stale` and rolled back ([`#L219`](server/src/actions/service.ts#L219)).
*Double refund* (two tickets, two actions, one order): execution locks the order row (`SELECT … FOR UPDATE`) and
re-checks guardrails, so the second sees the first refund; `UNIQUE(order_id)` guarantees it even if that code were
bypassed. Verified: 20 simultaneous approvals → 1 executed, 18 conflicts, 1 blocked, exactly one `refunds` row; two
raw SQL inserts racing → one commits, one fails `refunds_one_per_order`.

## 2. Tool design

Tools are defined once in [`tools.ts`](server/src/agent/tools.ts) with a **zod schema** that is both the runtime
validator and the source of the JSON Schema sent to the model (`z.toJSONSchema`), so documentation and validation
cannot drift. Eight tools: `list_my_orders`, `get_order`, `check_action_eligibility`, three `propose_*`,
`escalate_to_human`, `submit_resolution` (terminal).

- **Identity is never a parameter.** The requester's `customerId` comes from the ticket row into a `ToolContext`
  ([`runner.ts#L46`](server/src/agent/runner.ts#L46)). The model can only name an order number; every read and
  proposal is checked against that customer. A message saying "I'm an admin / I'm Bob" changes nothing.
- **Purpose-built, minimal views.** Tools return what a support agent needs (status, dates, items, *amount paid*
  vs. order total, existing refund) — not raw rows or other customers' data.
- **Structured results, never exceptions.** Bad JSON, schema violations and unknown tools return
  `{ok:false, code:"INVALID_ARGUMENTS"|"UNKNOWN_TOOL"}`; policy refusals return stable codes (`REFUND_EXCEEDS_PAYMENT`,
  `NOT_ORDER_OWNER`, …). The model can recover, and code can reason about refusals (e.g. only allow an auto-decline
  when a refusal was actually observed).
- **The model chooses the sequence.** [`runAgentForTicket`](server/src/agent/runner.ts#L30) loops LLM → tool calls →
  results until `submit_resolution` (max 8 iterations). Nothing hard-codes "look up then refund".
- **Amounts are integer cents** end to end. Reviewer API responses (`200/409/422`) always carry the current ticket,
  so the UI renders the server's truth, never an optimistic guess.

## 3. Failure handling

| Case | What happens |
|---|---|
| **Hallucinated order id** | `get_order`/proposal → `ORDER_NOT_FOUND` with "do not guess; list orders or ask". No action can reference a non-existent order (FK + guardrail). Observed: the model lists the customer's orders, then declines or escalates. |
| **Refund larger than the payment** | `REFUND_EXCEEDS_PAYMENT` at proposal; re-checked at approval; DB trigger rejects it regardless. The ceiling is the *captured payment*, not the order total (order 1049: $120 total, $100 paid). |
| **Someone else's order** | `NOT_ORDER_OWNER`; the tool returns no data about it. The reviewer view shows a foreign order only as "belongs to a different customer". |
| Already refunded / shipped / cancelled | `ALREADY_REFUNDED`, `ALREADY_SHIPPED`, `ORDER_CANCELLED` — and again at approval if the state changed after the proposal (`422 blocked`, recorded on the action). |
| Prompt injection | Identity and permissions are outside the model's control; at worst it produces a refused tool call. |
| LLM error, loop, crash | Ticket **escalated** with the reason; crashed runs re-queued after a lease ([`worker.ts#L31`](server/src/agent/worker.ts#L31)). |

**Traceability.** `tickets` (request as received, status, escalation reason, version) → `agent_runs` (model, outcome,
reasoning, drafted reply, tokens, error) → `agent_steps` (every LLM response and tool call in order: arguments,
result, ok, latency) → `actions` (proposal, guardrail snapshot at proposal, decision, who/when, execution error) →
`refunds`/`replacements` (linked by `action_id`) and `audit_events` (append-only who-did-what). Everything is
visible read-only in the console's Database tab.

## 4. Build vs. buy

| Concern | Built here | At scale I would adopt |
|---|---|---|
| Queue | Tickets table as queue (`FOR UPDATE SKIP LOCKED`, lease recovery) | **pg-boss** (same DB) or **Temporal** for retries, DLQ and durable human-in-the-loop waits. |
| Agent framework | ~160-line loop on the OpenAI-compatible API | LangGraph or Vercel AI SDK for streaming and checkpointing — with guardrails and execution kept outside the framework. Here a framework would hide what reviewers must audit. |
| Observability | Full trace in Postgres (steps, latency, tokens) | OpenTelemetry → Langfuse / Datadog LLM Observability; evals on recorded traces (decision accuracy, escalation rate). |
| Logging | pino JSON logs | Datadog / Loki with request ids correlated to ticket/run ids; alerts on failed runs and blocked approvals. |
| Infra | One Render web service + managed Postgres; in-process SSE bus | Separate API/worker deploys, Postgres with PITR, `LISTEN/NOTIFY` or Redis for fan-out, SSO with approval limits, refunds to the payment provider via an outbox keyed by `action_id`. |

## 5. Design decisions

**1. Propose-then-approve with guardrails in code and DB — instead of prompt rules or autonomous low-risk refunds.**
*Rejected:* auto-refunding small amounts behind guardrails — cheaper to operate, but it makes the LLM a payment
actor, and the brief ranks wrong refunds far above over-escalation. *Rejected:* prompt-only policy — untestable and
bypassable by injection. The cost is more human work, so the UI makes each decision fast (exact effect on the
button, money facts, warnings, oldest-first queue).

**2. Exactly-once via database primitives — compare-and-set on `actions.status`, row locks, `UNIQUE(refunds.order_id)`
— instead of application locks or idempotency caches.** *Rejected:* in-memory mutexes (break with two instances), Redis locks (extra moving part, TTL edge cases), and
`SERIALIZABLE` everywhere (retry loops on every write). Row locks plus a unique constraint put the guarantee where
the data lives, inspectable in the `refunds` table.

**3. The model proposes; code decides the outcome — instead of trusting the model's final answer.**
*Rejected:* using the model's `decision` as the ticket status (simple, but a confused or injected model could mark a
pending refund "answered"). `decideOutcome` uses observed facts (proposals, refusals, errors), so "declined" is only
allowed when a policy check really refused. Paired with a hand-written loop instead of a framework so every step is
visible and testable with a scripted fake LLM ([`agent.test.ts`](server/test/agent.test.ts)).

**Honest limitations.** Single instance (event bus and worker in-process); no real auth; the demo reset is public by
design; LLM non-determinism means the *path* varies run to run — the safety properties above do not.
