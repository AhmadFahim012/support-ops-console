/**
 * Seed data. Each order exists to exercise a specific path; see the `scenario` notes.
 *
 *   npm run db:seed          -> insert seed data into an empty database
 *   npm run db:seed -- --reset (npm run db:reset) -> wipe ALL data (incl. tickets/runs) and re-seed
 */
import { sql } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { db, pool } from "./client.js";
import { customers, orderItems, orders, payments, refunds } from "./schema.js";

const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

const CUSTOMERS = [
  { id: 1, email: "alice@example.com", name: "Alice Johnson" },
  { id: 2, email: "bob@example.com", name: "Bob Smith" },
  { id: 3, email: "carol@example.com", name: "Carol Diaz" },
  { id: 4, email: "dan@example.com", name: "Dan Lee" },
];

type SeedOrder = {
  id: number;
  customerId: number;
  status: "processing" | "shipped" | "delivered" | "cancelled";
  placedDaysAgo: number;
  items: { sku: string; name: string; quantity: number; unitPriceCents: number }[];
  /** Captured amount; defaults to the order total. Lower when part was paid with non-refundable store credit. */
  paidCents?: number;
  method?: string;
  /** Pre-existing refund (already refunded order). */
  refundedCents?: number;
  scenario: string;
};

const ORDERS: SeedOrder[] = [
  {
    id: 1041, customerId: 1, status: "processing", placedDaysAgo: 1,
    items: [{ sku: "MUG-01", name: "Ceramic Mug", quantity: 2, unitPriceCents: 1450 }],
    scenario: "Unshipped -> cancellation can be approved (cancels + full refund)",
  },
  {
    id: 1042, customerId: 1, status: "shipped", placedDaysAgo: 4,
    items: [{ sku: "LAMP-02", name: "Desk Lamp", quantity: 1, unitPriceCents: 3999 }],
    scenario: "Shipped -> cancellation must be refused",
  },
  {
    id: 1043, customerId: 1, status: "delivered", placedDaysAgo: 12,
    items: [{ sku: "HDP-03", name: "Wireless Headphones", quantity: 1, unitPriceCents: 4999 }],
    scenario: "Brief example: 'I want a refund for order 1043' -> refund proposal, human approves",
  },
  {
    id: 1044, customerId: 1, status: "delivered", placedDaysAgo: 30,
    items: [{ sku: "BAG-04", name: "Canvas Tote Bag", quantity: 1, unitPriceCents: 2500 }],
    refundedCents: 2500,
    scenario: "Already refunded -> any further refund must be refused",
  },
  {
    id: 1045, customerId: 2, status: "delivered", placedDaysAgo: 6,
    items: [
      { sku: "VASE-05", name: "Glass Vase", quantity: 1, unitPriceCents: 5900 },
      { sku: "CARD-00", name: "Gift Card Message", quantity: 1, unitPriceCents: 0 },
    ],
    scenario: "Brief example: 'This arrived damaged, send a replacement' -> replacement proposal",
  },
  {
    id: 1046, customerId: 2, status: "processing", placedDaysAgo: 0,
    items: [{ sku: "BOOK-06", name: "Cookbook", quantity: 1, unitPriceCents: 3200 }],
    scenario: "Bob's unshipped order; Alice asking about it = someone else's order",
  },
  {
    id: 1047, customerId: 3, status: "delivered", placedDaysAgo: 9,
    items: [{ sku: "CHAIR-07", name: "Ergonomic Office Chair", quantity: 1, unitPriceCents: 89900 }],
    scenario: "High-value refund -> escalated with clear amount for the reviewer",
  },
  {
    id: 1048, customerId: 3, status: "cancelled", placedDaysAgo: 15,
    items: [{ sku: "PLANT-08", name: "Potted Fern", quantity: 1, unitPriceCents: 1800 }],
    refundedCents: 1800,
    scenario: "Already cancelled and refunded -> cancel/refund both refused",
  },
  {
    id: 1049, customerId: 4, status: "delivered", placedDaysAgo: 7,
    items: [{ sku: "SHOE-09", name: "Running Shoes", quantity: 1, unitPriceCents: 12000 }],
    paidCents: 10000, method: "card (+$20.00 store credit)",
    scenario: "Total $120 but only $100 captured -> refund ceiling is $100, a $120 refund must be refused",
  },
  {
    id: 1050, customerId: 4, status: "shipped", placedDaysAgo: 2,
    items: [{ sku: "WATCH-10", name: "Smart Watch", quantity: 1, unitPriceCents: 19900 }],
    scenario: "Shipped -> cancel refused; refund before delivery should be escalated",
  },
];

/** Returns false when skipped (ifEmpty and data already present). */
export async function seed({ reset = false, ifEmpty = false } = {}): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Serialize concurrent seeds/resets (e.g. two reset clicks) on a transaction-scoped advisory lock.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(424242)`);
    if (ifEmpty && !reset) {
      const existing = await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM customers`);
      if ((existing.rows[0]?.n ?? 0) > 0) return false;
    }
    if (reset) {
      // Sequences are deliberately NOT restarted: an agent run still in flight from before the reset must never
      // find its old ticket/run id reused by new data (its writes then fail on foreign keys instead of landing on
      // someone else's ticket). Customers and orders use explicit seed ids, so they are unaffected.
      await tx.execute(sql`
        TRUNCATE audit_events, refunds, replacements, actions, agent_steps, agent_runs, tickets,
                 payments, order_items, orders, customers
        CASCADE`);
    }

    await tx.insert(customers).values(CUSTOMERS);

    for (const o of ORDERS) {
      const total = o.items.reduce((sum, i) => sum + i.quantity * i.unitPriceCents, 0);
      const placedAt = daysAgo(o.placedDaysAgo);
      const shipped = o.status === "shipped" || o.status === "delivered";
      await tx.insert(orders).values({
        id: o.id,
        customerId: o.customerId,
        status: o.status,
        totalCents: total,
        placedAt,
        shippedAt: shipped ? daysAgo(Math.max(o.placedDaysAgo - 1, 0)) : null,
        deliveredAt: o.status === "delivered" ? daysAgo(Math.max(o.placedDaysAgo - 3, 0)) : null,
        cancelledAt: o.status === "cancelled" ? daysAgo(Math.max(o.placedDaysAgo - 1, 0)) : null,
      });
      await tx.insert(orderItems).values(o.items.map((i) => ({ ...i, orderId: o.id })));
      const [payment] = await tx
        .insert(payments)
        .values({ orderId: o.id, amountCents: o.paidCents ?? total, method: o.method ?? "card", capturedAt: placedAt })
        .returning({ id: payments.id });
      if (o.refundedCents && payment) {
        await tx.insert(refunds).values({
          orderId: o.id,
          paymentId: payment.id,
          amountCents: o.refundedCents,
          reason: "Seeded historical refund",
          createdBy: "seed",
        });
      }
    }

    // Explicit ids were inserted; move sequences past them so new rows don't collide.
    await tx.execute(sql`SELECT setval(pg_get_serial_sequence('orders', 'id'), (SELECT max(id) FROM orders))`);
    await tx.execute(sql`SELECT setval(pg_get_serial_sequence('customers', 'id'), (SELECT max(id) FROM customers))`);
    return true;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const reset = process.argv.includes("--reset");
  const ifEmpty = process.argv.includes("--if-empty");
  seed({ reset, ifEmpty })
    .then((done) =>
      console.log(done ? `Seeded ${CUSTOMERS.length} customers and ${ORDERS.length} orders${reset ? " (after reset)" : ""}.` : "Seed skipped: data already present."),
    )
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
