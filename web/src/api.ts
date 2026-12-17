import type { Customer, DecisionResponse, QueueRow, TicketDetail } from "./types";

async function http<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  customers: () => http<Customer[]>("/api/customers"),
  tickets: () => http<QueueRow[]>("/api/tickets"),
  ticket: (id: number) => http<TicketDetail>(`/api/tickets/${id}`),
  createTicket: (customerEmail: string, message: string) =>
    http<{ id: number }>("/api/tickets", { method: "POST", body: JSON.stringify({ customerEmail, message }) }),

  /**
   * Decisions never throw on 409/422: those are normal outcomes in a multi-reviewer system and the response
   * carries the current ticket state, which the UI renders.
   */
  decide: async (
    kind: "approve" | "reject" | "close",
    id: number,
    body: { reviewer: string; note?: string; expectedVersion: number },
  ): Promise<DecisionResponse> => {
    const url = kind === "close" ? `/api/tickets/${id}/close` : `/api/actions/${id}/${kind}`;
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => ({}));
    if (res.status === 400 || res.status >= 500) throw new Error(json.message ?? json.error ?? `HTTP ${res.status}`);
    return json as DecisionResponse;
  },
};
