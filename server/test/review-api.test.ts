/** HTTP-level tests of the reviewer endpoints, including the two-reviewer scenario from the brief. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { proposeAction } from "../src/actions/service.js";
import { buildApp } from "../src/app.js";
import { pool } from "../src/db/client.js";
import { ALICE, createTicket, refundsFor, resetDb, ticketById } from "./helpers.js";

let app: Awaited<ReturnType<typeof buildApp>>["app"];
beforeAll(async () => {
  ({ app } = await buildApp({ llm: null }));
});
beforeEach(resetDb);
afterAll(async () => {
  await app.close();
  await pool.end();
});

async function pendingRefund() {
  const ticketId = await createTicket(ALICE, "refund 1043");
  const res = await proposeAction({ ticketId, runId: null, customerId: ALICE, orderId: 1043, type: "refund", rationale: "t" });
  if (!res.ok) throw new Error("expected proposal");
  return { ticketId, actionId: res.actionId, version: (await ticketById(ticketId)).version };
}

const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });

describe("reviewer API", () => {
  it("two reviewers approve at the same time: one 200, one 409 with the updated ticket", async () => {
    const { actionId, version } = await pendingRefund();
    const [a, b] = await Promise.all([
      post(`/api/actions/${actionId}/approve`, { reviewer: "Alice R", expectedVersion: version }),
      post(`/api/actions/${actionId}/approve`, { reviewer: "Bob R", expectedVersion: version }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const loser = [a, b].find((r) => r.statusCode === 409)!.json();
    expect(loser.outcome).toBe("conflict");
    expect(loser.ticket.ticket.status).toBe("approved");
    expect(loser.ticket.actions[0]).toMatchObject({ status: "executed" });
    expect(await refundsFor(1043)).toHaveLength(1);
  });

  it("approving from a stale view is refused and nothing executes", async () => {
    const { actionId, version } = await pendingRefund();
    const r = await post(`/api/actions/${actionId}/approve`, { reviewer: "R", expectedVersion: version + 1 });
    expect(r.statusCode).toBe(409);
    expect(r.json().outcome).toBe("stale");
    expect(r.json().ticket.actions[0].status).toBe("pending");
    expect(await refundsFor(1043)).toHaveLength(0);
  });

  it("an escalation with a pending action cannot be closed without deciding the action", async () => {
    const { ticketId } = await pendingRefund();
    const r = await post(`/api/tickets/${ticketId}/close`, { reviewer: "R", note: "done elsewhere" });
    expect(r.statusCode).toBe(409);
    expect(r.json().outcome).toBe("has_pending_action");
  });

  it("an escalation without an action can be closed once", async () => {
    const ticketId = await createTicket(ALICE, "ambiguous");
    const first = await post(`/api/tickets/${ticketId}/close`, { reviewer: "R", note: "Replied by email" });
    const second = await post(`/api/tickets/${ticketId}/close`, { reviewer: "S", note: "Replied by email" });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(409);
    expect(second.json().ticket.ticket.status).toBe("closed");
  });

  it("requires a reviewer name", async () => {
    const { actionId } = await pendingRefund();
    expect((await post(`/api/actions/${actionId}/approve`, {})).statusCode).toBe(400);
  });
});
