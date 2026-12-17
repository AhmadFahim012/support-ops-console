/**
 * In-process change feed. Anything that changes a ticket publishes here; the SSE endpoint fans it out to every
 * open console so reviewers see updates without reloading. The browser always refetches from the API on an event,
 * so events carry ids only — the database stays the single source of truth.
 *
 * Single-instance by design (see ARCHITECTURE.md). With several instances this becomes Postgres LISTEN/NOTIFY or
 * Redis pub/sub; the API/UI contract does not change.
 */
import { EventEmitter } from "node:events";

export type ChangeEvent = { type: "ticket_changed"; ticketId: number } | { type: "reset" };

const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publishTicketChanged(ticketId: number): void {
  bus.emit("change", { type: "ticket_changed", ticketId } satisfies ChangeEvent);
}

/** All data was wiped and re-seeded (demo reset): consoles should refetch everything. */
export function publishReset(): void {
  bus.emit("change", { type: "reset" } satisfies ChangeEvent);
}

export function subscribe(listener: (e: ChangeEvent) => void): () => void {
  bus.on("change", listener);
  return () => bus.off("change", listener);
}
