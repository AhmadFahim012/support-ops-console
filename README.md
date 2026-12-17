# Support Operations Console

AI-assisted support console for an e-commerce store. An LLM agent reads customer requests, looks up orders
through tools, and proposes actions; guarded actions (refunds, cancellations, replacements) only execute when a
human reviewer approves them.

> Work in progress — live URL, the console UI and architecture notes are added as features land.

## Stack

TypeScript end to end · Fastify · PostgreSQL 16 · Drizzle ORM (SQL migrations) · OpenAI-compatible LLM API

## Local setup

Prerequisites: Node.js ≥ 20, Docker.

```bash
cp .env.example .env          # then set LLM_API_KEY
npm install
npm run db:up                 # Postgres 16 in Docker on localhost:5433
npm run db:migrate            # apply SQL migrations (server/drizzle)
npm run db:seed               # seed customers and orders
npm run dev                   # API on http://localhost:3000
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
