# Support Operations Console

AI-assisted support console for an e-commerce store. An LLM agent reads customer requests, looks up orders
through tools, and proposes actions; guarded actions (refunds, cancellations, replacements) only execute when a
human reviewer approves them.

> Live URL and ARCHITECTURE.md are added with the deployment feature.

## Stack

TypeScript end to end · Fastify · PostgreSQL 16 · Drizzle ORM (SQL migrations) · OpenAI-compatible LLM API ·
React + Vite + TanStack Query

## Local setup

Prerequisites: Node.js ≥ 20, Docker.

```bash
cp .env.example .env          # then set LLM_API_KEY
npm install
npm run db:up                 # Postgres 16 in Docker on localhost:5433
npm run db:migrate            # apply SQL migrations (server/drizzle)
npm run db:seed               # seed customers and orders
```

Development (two terminals, hot reload):

```bash
npm run dev:server            # API + agent worker on http://localhost:3000
npm run dev:web               # console on http://localhost:5173 (proxies /api)
```

Production-like (one process serves API and built console on :3000):

```bash
npm run build
node --env-file=.env server/dist/index.js
```

`npm run db:reset` wipes all data (including tickets and agent runs) and re-seeds.

## Seed data

| Order | Customer | State | Exercises |
|---|---|---|---|
| 1041 | alice@example.com | processing | Cancellation can be approved (cancel + full refund) |
| 1042 | alice@example.com | shipped | Cancellation must be refused |
| 1043 | alice@example.com | delivered, $49.99 | "I want a refund for order 1043" |
| 1044 | alice@example.com | delivered, refunded | Second refund must be refused |
| 1045 | bob@example.com | delivered | "Arrived damaged, send a replacement" |
| 1046 | bob@example.com | processing | Someone else's order when asked by Alice |
| 1047 | carol@example.com | delivered, $899 | High-value refund |
| 1048 | carol@example.com | cancelled, refunded | Cancel/refund both refused |
| 1049 | dan@example.com | delivered, $120 total / $100 paid | Refund above the captured payment must be refused |
| 1050 | dan@example.com | shipped | Cancel refused |

## Using the console

1. Enter a reviewer name (per browser tab — two tabs can be two reviewers).
2. **+ Simulate customer request** submits a request as a seeded customer (example buttons included).
3. The agent runs in the background; the ticket appears in **Needs review** if a human is needed, or in
   **Auto-resolved** if it was answered or declined by policy.
4. Open an escalation to see the proposed action, the agent’s reasoning, current order and payment facts, any
   competing proposals, the full agent trace and the audit log. **Approve** executes; **Reject** does not.

Live updates arrive over Server-Sent Events. If two reviewers approve the same escalation, it executes once; the
other reviewer is told “Someone else already decided this — your click did nothing” and sees the current state.

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | DB check + configured model |
| `GET` | `/api/customers` | Seeded customers (for the request form) |
| `POST` | `/api/tickets` | `{ customerEmail, message }` → creates a queued ticket; the agent runs asynchronously |
| `GET` | `/api/tickets?status=a,b` | Queue rows with latest proposed action |
| `GET` | `/api/tickets/:id` | Full trace: runs, every LLM/tool step, actions, related orders, audit events |
| `POST` | `/api/actions/:id/approve` | `{ reviewer, note?, expectedVersion? }` → executes once; 409 conflict/stale, 422 blocked |
| `POST` | `/api/actions/:id/reject` | `{ reviewer, note?, expectedVersion? }` |
| `POST` | `/api/tickets/:id/close` | `{ reviewer, note }` — close an escalation that has no pending action |
| `GET` | `/api/events` | Server-Sent Events: `{ type: "ticket_changed", ticketId }` |

## Agent

`server/src/agent/` — `runner.ts` is the tool-calling loop (the model chooses tools; max 8 iterations),
`tools.ts` the eight tools (read tools scoped to the requester; write tools only *propose*), `outcome.ts` the
code that decides the ticket status from what actually happened, `worker.ts` a Postgres-backed queue
(`FOR UPDATE SKIP LOCKED`). Every LLM response and tool call is stored in `agent_steps`.

## Tests

```bash
npm test        # guardrail unit tests + integration/concurrency tests against Postgres
```

Tests run against a separate `support_ops_test` database (created automatically on the same local Postgres;
override with `TEST_DATABASE_URL`). They cover every guardrail refusal plus the concurrency scenarios: two and ten
simultaneous approvals of one action, two refund actions for the same order approved at once, and approve vs
reject racing.

## Where the safety rules live

| Layer | File | What it does |
|---|---|---|
| Guardrails | `server/src/actions/guardrails.ts` | Pure rules: ownership, refund ≤ payment, no double refund, no cancel after ship, replacement rules |
| Execution | `server/src/actions/service.ts` | `proposeAction` (agent: validates, records *pending* only) · `approveAction` (human: compare-and-set claim, order row lock, guardrail re-check, write) · `rejectAction` |
| Database | `server/src/db/schema.ts`, `server/drizzle/0001_refund_guards.sql` | Constraints and triggers below — the last line of defence |

## Database-level guarantees

Enforced by Postgres regardless of which code path writes (see `server/src/db/schema.ts` and
`server/drizzle/0001_refund_guards.sql`):

- `refunds_one_per_order` — `UNIQUE(refunds.order_id)`: at most one refund per order; concurrent duplicate
  inserts fail with a unique violation.
- `refunds_amount_within_payment` trigger — a refund can never exceed the captured payment, nor point at
  another order's payment.
- `refunds_amount_positive` — no zero or negative refunds.
- `orders_no_cancel_after_ship` trigger — a shipped or delivered order can never become cancelled.
- `actions_one_pending_per_ticket` — at most one open proposal per ticket.
