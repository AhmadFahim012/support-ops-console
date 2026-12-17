/**
 * Integration tests against a real Postgres: proposal guardrails, approval execution, and the two concurrency
 * scenarios from the brief (double refund, double approval).
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { approveAction, proposeAction, rejectAction } from "../src/actions/service.js";
import { pool } from "../src/db/client.js";
import { ALICE, BOB, DAN, actionById, createTicket, orderStatus, refundsFor, resetDb, ticketById } from "./helpers.js";

beforeEach(resetDb);
afterAll(() => pool.end());

async function proposeRefund(customerId: number, orderId: number, amountCents?: number) {
  const ticketId = await createTicket(customerId, `refund ${orderId}`);
  const res = await proposeAction({ ticketId, runId: null, customerId, orderId, type: "refund", amountCents, rationale: "test" });
  return { ticketId, res };
}

describe("proposal guardrails (agent side)", () => {
  it("records a pending action without moving money", async () => {
    const { res } = await proposeRefund(ALICE, 1043);
    expect(res).toMatchObject({ ok: true, amountCents: 4999 });
    expect(await refundsFor(1043)).toHaveLength(0);
  });

  it.each([
    ["hallucinated order id", ALICE, 9999, undefined, "ORDER_NOT_FOUND"],
    ["someone else's order", ALICE, 1046, undefined, "NOT_ORDER_OWNER"],
    ["refund larger than payment", DAN, 1049, 12000, "REFUND_EXCEEDS_PAYMENT"],
    ["already-refunded order", ALICE, 1044, undefined, "ALREADY_REFUNDED"],
  ])("refuses %s", async (_label, customer, orderId, amount, expected) => {
    const { res } = await proposeRefund(customer, orderId, amount);
    expect(res).toMatchObject({ ok: false, code: expected });
  });

  it("refuses cancelling a shipped order", async () => {
    const ticketId = await createTicket(ALICE, "cancel 1042");
    const res = await proposeAction({ ticketId, runId: null, customerId: ALICE, orderId: 1042, type: "cancel", rationale: "t" });
    expect(res).toMatchObject({ ok: false, code: "ALREADY_SHIPPED" });
  });

  it("allows only one pending proposal per ticket", async () => {
    const { ticketId } = await proposeRefund(ALICE, 1043);
    const second = await proposeAction({ ticketId, runId: null, customerId: ALICE, orderId: 1043, type: "refund", rationale: "t" });
    expect(second).toMatchObject({ ok: false, code: "PROPOSAL_ALREADY_PENDING" });
  });
});

describe("approval executes guarded actions (human side)", () => {
  it("approving a refund writes exactly one refund and closes the ticket", async () => {
    const { ticketId, res } = await proposeRefund(ALICE, 1043);
    if (!res.ok) throw new Error("expected proposal");
    const out = await approveAction(res.actionId, "reviewer-a");
    expect(out).toMatchObject({ ok: true, outcome: "executed" });
    expect(await refundsFor(1043)).toEqual([expect.objectContaining({ amountCents: 4999, actionId: res.actionId })]);
    expect(await ticketById(ticketId)).toMatchObject({ status: "approved", version: 2 });
  });

  it("approving a cancellation cancels the order and refunds it in one transaction", async () => {
    const ticketId = await createTicket(ALICE, "cancel 1041");
    const res = await proposeAction({ ticketId, runId: null, customerId: ALICE, orderId: 1041, type: "cancel", rationale: "t" });
    if (!res.ok) throw new Error("expected proposal");
    expect(await approveAction(res.actionId, "reviewer-a")).toMatchObject({ outcome: "executed" });
    expect(await orderStatus(1041)).toBe("cancelled");
    expect(await refundsFor(1041)).toHaveLength(1);
  });

  it("rejecting writes nothing", async () => {
    const { ticketId, res } = await proposeRefund(ALICE, 1043);
    if (!res.ok) throw new Error("expected proposal");
    expect(await rejectAction(res.actionId, "reviewer-a", "not eligible")).toMatchObject({ outcome: "rejected" });
    expect(await refundsFor(1043)).toHaveLength(0);
    expect(await ticketById(ticketId)).toMatchObject({ status: "rejected" });
  });

  it("re-checks guardrails at approval time (order changed after the proposal)", async () => {
    const a = await proposeRefund(ALICE, 1043);
    const b = await proposeRefund(ALICE, 1043); // second ticket, same order
    if (!a.res.ok || !b.res.ok) throw new Error("expected proposals");
    await approveAction(a.res.actionId, "reviewer-a");
    const second = await approveAction(b.res.actionId, "reviewer-b");
    expect(second).toMatchObject({ ok: false, outcome: "blocked", code: "ALREADY_REFUNDED" });
    expect(await actionById(b.res.actionId)).toMatchObject({ status: "failed" });
    expect(await refundsFor(1043)).toHaveLength(1);
  });
});

describe("concurrency", () => {
  it("double approval: two reviewers approve the same action at once -> executes exactly once", async () => {
    const { res } = await proposeRefund(ALICE, 1043);
    if (!res.ok) throw new Error("expected proposal");
    const results = await Promise.all([
      approveAction(res.actionId, "reviewer-a"),
      approveAction(res.actionId, "reviewer-b"),
    ]);
    const outcomes = results.map((r) => r.outcome).sort();
    expect(outcomes).toEqual(["conflict", "executed"]);
    const loser = results.find((r) => r.outcome === "conflict")!;
    // The losing reviewer receives the updated state, not an error page.
    expect(loser).toMatchObject({ action: { status: "executed" } });
    expect(await refundsFor(1043)).toHaveLength(1);
  });

  it("double approval under load: 10 simultaneous approvals -> 1 executed, 9 conflicts", async () => {
    const { res } = await proposeRefund(ALICE, 1043);
    if (!res.ok) throw new Error("expected proposal");
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => approveAction(res.actionId, `r${i}`)));
    expect(results.filter((r) => r.outcome === "executed")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "conflict")).toHaveLength(9);
    expect(await refundsFor(1043)).toHaveLength(1);
  });

  it("double refund: two different refund actions for the same order approved at once -> exactly one refund", async () => {
    const a = await proposeRefund(ALICE, 1043);
    const b = await proposeRefund(ALICE, 1043);
    if (!a.res.ok || !b.res.ok) throw new Error("expected proposals");
    const results = await Promise.all([
      approveAction(a.res.actionId, "reviewer-a"),
      approveAction(b.res.actionId, "reviewer-b"),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(["blocked", "executed"]);
    expect(await refundsFor(1043)).toHaveLength(1);
  });

  it("approve vs reject racing on one action -> exactly one decision wins", async () => {
    const { res } = await proposeRefund(BOB, 1045);
    if (!res.ok) throw new Error("expected proposal");
    const results = await Promise.all([approveAction(res.actionId, "a"), rejectAction(res.actionId, "b")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "conflict")).toHaveLength(1);
    const refunded = (await refundsFor(1045)).length;
    const final = await actionById(res.actionId);
    // Consistent: refund exists if and only if approve won.
    expect(refunded).toBe(final.status === "executed" ? 1 : 0);
  });
});
