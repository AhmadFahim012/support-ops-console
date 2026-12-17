import { describe, expect, it } from "vitest";
import { evaluateAction, type OrderSnapshot } from "../src/actions/guardrails.js";

const order = (over: Partial<OrderSnapshot> = {}): OrderSnapshot => ({
  id: 1043,
  customerId: 1,
  status: "delivered",
  totalCents: 4999,
  currency: "USD",
  payment: { id: 3, amountCents: 4999 },
  refund: null,
  replacement: null,
  ...over,
});

const code = (r: ReturnType<typeof evaluateAction>) => (r.allowed ? "ALLOWED" : r.code);

describe("ownership", () => {
  it("refuses unknown (e.g. hallucinated) order ids", () => {
    expect(code(evaluateAction(null, 1, "refund"))).toBe("ORDER_NOT_FOUND");
  });
  it("refuses someone else's order for every action type", () => {
    for (const type of ["refund", "cancel", "replacement"] as const) {
      expect(code(evaluateAction(order({ customerId: 2 }), 1, type))).toBe("NOT_ORDER_OWNER");
    }
  });
});

describe("refund", () => {
  it("defaults to a full refund of the captured payment", () => {
    expect(evaluateAction(order(), 1, "refund")).toEqual({ allowed: true, amountCents: 4999 });
  });
  it("allows a partial refund", () => {
    expect(evaluateAction(order(), 1, "refund", 1000)).toEqual({ allowed: true, amountCents: 1000 });
  });
  it("refuses refunding more than was paid (ceiling is the payment, not the order total)", () => {
    const o = order({ totalCents: 12000, payment: { id: 9, amountCents: 10000 } });
    expect(code(evaluateAction(o, 1, "refund", 12000))).toBe("REFUND_EXCEEDS_PAYMENT");
    expect(code(evaluateAction(o, 1, "refund", 10000))).toBe("ALLOWED");
  });
  it("refuses an already-refunded order", () => {
    expect(code(evaluateAction(order({ refund: { id: 1, amountCents: 100 } }), 1, "refund", 100))).toBe("ALREADY_REFUNDED");
  });
  it("refuses zero, negative and fractional amounts", () => {
    for (const amt of [0, -500, 10.5]) expect(code(evaluateAction(order(), 1, "refund", amt))).toBe("INVALID_AMOUNT");
  });
  it("routes unshipped orders to cancellation instead", () => {
    expect(code(evaluateAction(order({ status: "processing" }), 1, "refund"))).toBe("NOT_YET_SHIPPED_USE_CANCEL");
  });
  it("refuses orders without a captured payment", () => {
    expect(code(evaluateAction(order({ payment: null }), 1, "refund"))).toBe("NO_CAPTURED_PAYMENT");
  });
});

describe("cancel", () => {
  it("allows cancelling an unshipped order and refunds the full payment", () => {
    expect(evaluateAction(order({ status: "processing" }), 1, "cancel")).toEqual({ allowed: true, amountCents: 4999 });
  });
  it("refuses cancelling a shipped or delivered order", () => {
    expect(code(evaluateAction(order({ status: "shipped" }), 1, "cancel"))).toBe("ALREADY_SHIPPED");
    expect(code(evaluateAction(order({ status: "delivered" }), 1, "cancel"))).toBe("ALREADY_SHIPPED");
  });
  it("refuses cancelling an already-cancelled order", () => {
    expect(code(evaluateAction(order({ status: "cancelled" }), 1, "cancel"))).toBe("ORDER_CANCELLED");
  });
});

describe("replacement", () => {
  it("allows one replacement for a delivered order", () => {
    expect(code(evaluateAction(order(), 1, "replacement"))).toBe("ALLOWED");
    expect(code(evaluateAction(order({ replacement: { id: 1 } }), 1, "replacement"))).toBe("REPLACEMENT_EXISTS");
  });
  it("refuses replacement for undelivered or refunded orders", () => {
    expect(code(evaluateAction(order({ status: "shipped" }), 1, "replacement"))).toBe("NOT_DELIVERED");
    expect(code(evaluateAction(order({ refund: { id: 1, amountCents: 4999 } }), 1, "replacement"))).toBe("ALREADY_REFUNDED");
  });
});
