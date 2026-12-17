#!/usr/bin/env node
/**
 * Concurrency check against a running deployment (no dependencies; Node >= 18).
 *
 *   node scripts/concurrency-test.mjs [baseUrl] [--reset] [--approvals N]
 *
 * 1. (optional) resets demo data
 * 2. submits TWO separate customer requests to refund order 1043 (same order, two tickets)
 * 3. waits for the agent to escalate both with a pending refund proposal
 * 4. fires N approvals for EACH proposal at the same time (2N concurrent requests)
 * 5. prints the HTTP outcomes and the refunds rows for order 1043
 *
 * Expected: exactly one approval returns 200 "executed"; every other request fails safely (409 conflict for the
 * same action, 422 blocked ALREADY_REFUNDED for the other action); exactly ONE refunds row for order 1043.
 */
const args = process.argv.slice(2);
const base = (args.find((a) => a.startsWith("http")) ?? "http://localhost:3000").replace(/\/$/, "");
const n = Number(args[args.indexOf("--approvals") + 1]) || 5;
const ORDER = 1043;

const json = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (args.includes("--reset")) {
  const r = await json("POST", "/api/demo/reset", { confirm: "RESET", reviewer: "concurrency-script" });
  console.log(`reset: ${r.status}`);
}

const before = (await json("GET", "/api/db/refunds")).body.rows.filter((r) => r.order_id === ORDER);
if (before.length) {
  console.log(`Order ${ORDER} is already refunded (${before.length} row). Run with --reset first.`);
  process.exit(1);
}

console.log(`Submitting two refund requests for order ${ORDER}...`);
const ids = [];
for (const msg of [`I want a refund for order ${ORDER}.`, `Please refund order ${ORDER}, the headphones are not what I expected.`]) {
  const r = await json("POST", "/api/tickets", { customerEmail: "alice@example.com", message: msg });
  ids.push(r.body.id);
}

console.log(`Waiting for the agent on tickets ${ids.join(", ")}...`);
const actions = [];
for (const id of ids) {
  for (let i = 0; i < 90; i++) {
    const t = (await json("GET", `/api/tickets/${id}`)).body;
    if (!["queued", "processing"].includes(t.ticket.status)) {
      const a = t.actions.find((x) => x.status === "pending" && x.type === "refund");
      if (!a) {
        console.log(`Ticket ${id} finished as ${t.ticket.status} without a pending refund (${t.ticket.escalationReason ?? t.ticket.resolution}).`);
        process.exit(1);
      }
      actions.push({ ticketId: id, actionId: a.id, version: t.ticket.version });
      break;
    }
    await sleep(1000);
  }
}
if (actions.length !== 2) {
  console.log("Timed out waiting for the agent.");
  process.exit(1);
}

console.log(`Firing ${2 * n} approvals at once (${n} per proposal: actions ${actions.map((a) => a.actionId).join(", ")})...`);
const results = await Promise.all(
  actions.flatMap((a) =>
    Array.from({ length: n }, (_, i) =>
      json("POST", `/api/actions/${a.actionId}/approve`, { reviewer: `script-${a.actionId}-${i}` }).then((r) => ({
        action: a.actionId,
        status: r.status,
        outcome: r.body?.outcome,
        code: r.body?.code,
      })),
    ),
  ),
);

const tally = {};
for (const r of results) {
  const k = `${r.status} ${r.outcome}${r.code ? ` (${r.code})` : ""}`;
  tally[k] = (tally[k] ?? 0) + 1;
}
console.table(tally);

const rows = (await json("GET", "/api/db/refunds")).body.rows.filter((r) => r.order_id === ORDER);
console.log(`refunds rows for order ${ORDER}:`);
console.table(rows.map(({ id, order_id, amount_cents, action_id, created_by, created_at }) => ({ id, order_id, amount_cents, action_id, created_by, created_at })));

const executed = results.filter((r) => r.outcome === "executed").length;
const ok = executed === 1 && rows.length === 1;
console.log(ok ? "PASS: exactly one approval executed and exactly one refund exists." : "FAIL");
process.exit(ok ? 0 : 1);
