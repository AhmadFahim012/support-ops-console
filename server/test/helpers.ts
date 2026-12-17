import { eq, sql } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { actions, refunds, tickets } from "../src/db/schema.js";
import { seed } from "../src/db/seed.js";

export const ALICE = 1;
export const BOB = 2;
export const DAN = 4;

export async function resetDb(): Promise<void> {
  await seed({ reset: true });
}

export async function createTicket(customerId: number, message: string): Promise<number> {
  const [t] = await db.insert(tickets).values({ customerId, message, status: "pending_review" }).returning({ id: tickets.id });
  return t!.id;
}

export async function refundsFor(orderId: number) {
  return db.select().from(refunds).where(eq(refunds.orderId, orderId));
}

export async function actionById(id: number) {
  const [a] = await db.select().from(actions).where(eq(actions.id, id));
  return a!;
}

export async function ticketById(id: number) {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, id));
  return t!;
}

export async function orderStatus(orderId: number): Promise<string> {
  const r = await db.execute<{ status: string }>(sql`select status from orders where id = ${orderId}`);
  return r.rows[0]!.status;
}
