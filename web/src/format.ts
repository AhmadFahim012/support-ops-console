import type { ActionType, QueueRow, TicketStatus } from "./types";

export const money = (cents: number | null | undefined, currency = "USD") =>
  cents == null ? "—" : new Intl.NumberFormat("en-US", { style: "currency", currency }).format(cents / 100);

export const dateTime = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—";

export const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { timeStyle: "medium" });

export function ago(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const actionLabel = (type: ActionType, amountCents: number | null, orderId: number) => {
  switch (type) {
    case "refund":
      return `Refund ${money(amountCents)} on order ${orderId}`;
    case "cancel":
      return `Cancel order ${orderId}${amountCents ? ` and refund ${money(amountCents)}` : ""}`;
    case "replacement":
      return `Send replacement for order ${orderId}`;
  }
};

export type Tone = "warn" | "ok" | "bad" | "muted" | "info";

/** What the queue shows as the agent/human decision for a ticket. */
export function decisionBadge(row: Pick<QueueRow, "status" | "resolution" | "action">): { label: string; tone: Tone } {
  const s: TicketStatus = row.status;
  switch (s) {
    case "queued":
      return { label: "Queued", tone: "muted" };
    case "processing":
      return { label: "Agent working…", tone: "info" };
    case "pending_review":
      return { label: "Escalated · needs review", tone: "warn" };
    case "auto_resolved":
      return row.resolution?.startsWith("Declined")
        ? { label: "Auto · declined by policy", tone: "muted" }
        : { label: "Auto · answered", tone: "muted" };
    case "approved":
      return { label: `Approved${row.action?.decidedBy ? ` by ${row.action.decidedBy}` : ""} · executed`, tone: "ok" };
    case "rejected":
      return { label: `Rejected${row.action?.decidedBy ? ` by ${row.action.decidedBy}` : ""}`, tone: "bad" };
    case "failed":
      return { label: "Approval blocked · needs attention", tone: "bad" };
    case "closed":
      return { label: "Closed by reviewer", tone: "ok" };
  }
}

/** "Jordan Lee" -> "JL", for avatars. */
export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("") || "?";
