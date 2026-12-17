import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { IconAlert, IconCheck, IconInfo, IconRefresh } from "./icons";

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
      <div className="db-title">
        <div>
          <h2>Database</h2>
          <p className="muted">Read-only view of the live tables · newest 200 rows · refreshes automatically.</p>
        </div>
        <div className="spacer" />
        <button
          className="danger"
          disabled={reset.isPending}
          onClick={() => {
            if (window.confirm("Reset demo data?\n\nThis deletes ALL tickets, agent runs, actions and refunds made in this demo and restores the original seed orders. Everyone using the console is affected.")) {
              reset.mutate();
            }
          }}
        >
          <IconRefresh size={15} /> {reset.isPending ? "Resetting…" : "Reset demo data"}
        </button>
      </div>
      <nav className="db-tabs" aria-label="Tables">
        {(tables.data ?? []).map((t) => (
          <button key={t.table} className={t.table === table ? "active" : ""} onClick={() => setTable(t.table)}>
            {t.table} <span className="count">{t.rows}</span>
          </button>
        ))}
      </nav>
      {reset.isError && <div className="banner bad"><IconAlert /><span className="banner-body">{(reset.error as Error).message}</span></div>}
      {reset.isSuccess && <div className="banner ok"><IconCheck /><span className="banner-body">Demo data reset to the original seed.</span></div>}
      <div className="db-note">
        <IconInfo size={15} className="muted" />
        <span><code>{table}</code>: {NOTES[table] ?? "Seed/commerce data."}</span>
      </div>
      {rows.isError && <div className="banner bad"><IconAlert /><span className="banner-body">{(rows.error as Error).message}</span></div>}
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
