import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { approveAction, proposeAction } from "../src/actions/service.js";
import { buildApp } from "../src/app.js";
import { pool } from "../src/db/client.js";
import { seed } from "../src/db/seed.js";
import { ALICE, createTicket, refundsFor, resetDb } from "./helpers.js";

let app: Awaited<ReturnType<typeof buildApp>>["app"];
beforeAll(async () => {
  ({ app } = await buildApp({ llm: null }));
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("read-only inspection", () => {
  it("lists the refunds table with raw column names", async () => {
    const r = await app.inject({ method: "GET", url: "/api/db/refunds" });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.columns).toEqual(expect.arrayContaining(["order_id", "amount_cents", "action_id", "created_by"]));
    expect(body.rows).toHaveLength(2); // seeded historical refunds
  });

  it("only serves whitelisted tables", async () => {
    expect((await app.inject({ method: "GET", url: "/api/db/pg_user" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/db/refunds;drop table refunds" })).statusCode).toBe(404);
  });

  it("reports row counts", async () => {
    const r = (await app.inject({ method: "GET", url: "/api/db/tables" })).json();
    expect(r).toEqual(expect.arrayContaining([{ table: "orders", rows: 10 }]));
  });
});

describe("demo reset", () => {
  it("requires explicit confirmation", async () => {
    const r = await app.inject({ method: "POST", url: "/api/demo/reset", payload: { reviewer: "R" } });
    expect(r.statusCode).toBe(400);
  });

  it("restores the seed after refunds were executed", async () => {
    const ticketId = await createTicket(ALICE, "refund 1043");
    const p = await proposeAction({ ticketId, runId: null, customerId: ALICE, orderId: 1043, type: "refund", rationale: "t" });
    if (!p.ok) throw new Error("expected proposal");
    await approveAction(p.actionId, "R");
    expect(await refundsFor(1043)).toHaveLength(1);

    const r = await app.inject({ method: "POST", url: "/api/demo/reset", payload: { confirm: "RESET", reviewer: "R" } });
    expect(r.statusCode).toBe(200);
    expect(await refundsFor(1043)).toHaveLength(0);
    const tickets = (await app.inject({ method: "GET", url: "/api/tickets" })).json();
    expect(tickets).toHaveLength(0);
  });

  it("seed --if-empty is a no-op on a populated database (safe on every deploy)", async () => {
    expect(await seed({ ifEmpty: true })).toBe(false);
  });
});

describe("reset does not reuse ids", () => {
  it("tickets created after a reset get new ids, so in-flight runs can never touch them", async () => {
    const before = await createTicket(ALICE, "before reset");
    await seed({ reset: true });
    const after = await createTicket(ALICE, "after reset");
    expect(after).toBeGreaterThan(before);
  });
});
