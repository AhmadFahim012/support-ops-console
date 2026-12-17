import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

type TableRows = { table: string; columns: string[]; rows: Record<string, unknown>[] };

const NOTES: Record<string, string> = {
  refunds:
    "UNIQUE(order_id): at most one refund per order. A trigger rejects any refund above the captured payment. action_id links each refund to the approval that executed it.",
  actions: "Agent proposals. Only a reviewer approval moves status pending → executed (compare-and-set; concurrent approvers get a conflict).",
  tickets: "Customer requests as received, with the code-decided status and escalation reason. version increments on every change.",
  agent_runs: "One row per agent loop: model, outcome, reasoning, iterations, tokens, error.",
  agent_steps: "Every LLM response and tool call in order, with exact arguments and results (including refusal codes).",
  audit_events: "Append-only log of who did what: agent proposals, reviewer decisions, blocks, resets.",
};

const fetchJson = async <T,>(url: string): Promise<T> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json() as Promise<T>;
};

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};

/** Read-only view of the raw tables, so reviewers of the deployed app can inspect what the brief asks about. */
export function DatabaseView({ reviewer }: { reviewer: string }) {
  const qc = useQueryClient();
  const [table, setTable] = useState("refunds");
  const tables = useQuery({ queryKey: ["db", "tables"], queryFn: () => fetchJson<{ table: string; rows: number }[]>("/api/db/tables") });
  const rows = useQuery({ queryKey: ["db", table], queryFn: () => fetchJson<TableRows>(`/api/db/${table}`), refetchInterval: 10_000 });

  const reset = useMutation({
    mutationFn: async () => {
      const r = await fetch("/api/demo/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: "RESET", reviewer }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.message ?? `HTTP ${r.status}`);
    },
    onSuccess: () => qc.invalidateQueries(),
  });

  return (
    <div className="dbview">
      <div className="db-head">
        <nav className="tabs">
          {(tables.data ?? []).map((t) => (
            <button key={t.table} className={t.table === table ? "tab active" : "tab"} onClick={() => setTable(t.table)}>
              {t.table} <span className="count">{t.rows}</span>
            </button>
          ))}
        </nav>
        <div className="spacer" />
        <button
          className="reject"
          disabled={reset.isPending}
          onClick={() => {
            if (window.confirm("Reset demo data?\n\nThis deletes ALL tickets, agent runs, actions and refunds made in this demo and restores the original seed orders. Everyone using the console is affected.")) {
              reset.mutate();
            }
          }}
        >
          {reset.isPending ? "Resetting…" : "Reset demo data"}
        </button>
      </div>
      {reset.isError && <div className="banner bad">{(reset.error as Error).message}</div>}
      {reset.isSuccess && <div className="banner ok">Demo data reset to the original seed.</div>}
      <p className="muted small">
        Read-only, newest 200 rows, live. <code>{table}</code>: {NOTES[table] ?? "Seed/commerce data."}
      </p>
      {rows.isError && <div className="banner bad">{(rows.error as Error).message}</div>}
      {rows.data && (
        <div className="table-wrap">
          <table className="raw">
            <thead>
              <tr>{rows.data.columns.map((c) => <th key={c}>{c}</th>)}</tr>
            </thead>
            <tbody>
              {rows.data.rows.length === 0 && (
                <tr><td colSpan={rows.data.columns.length} className="muted">No rows.</td></tr>
              )}
              {rows.data.rows.map((r, i) => (
                <tr key={i}>
                  {rows.data!.columns.map((c) => (
                    <td key={c} title={cell(r[c])} className={r[c] == null ? "null" : undefined}>{cell(r[c])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
