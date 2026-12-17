import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { DatabaseView } from "./DatabaseView";
import { ago, decisionBadge } from "./format";
import { useLiveUpdates } from "./live";
import { NewRequest } from "./NewRequest";
import { TicketPanel } from "./TicketPanel";
import type { QueueRow, TicketStatus } from "./types";

const TABS: { key: string; label: string; statuses: TicketStatus[]; oldestFirst?: boolean }[] = [
  { key: "review", label: "Needs review", statuses: ["pending_review", "failed"], oldestFirst: true },
  { key: "running", label: "In progress", statuses: ["queued", "processing"] },
  { key: "auto", label: "Auto-resolved", statuses: ["auto_resolved"] },
  { key: "decided", label: "Decided", statuses: ["approved", "rejected", "closed"] },
  { key: "all", label: "All", statuses: [] },
];

/** Selected ticket lives in the URL hash so a reviewer can share a link to an escalation. */
function useHashTicket(): [number | null, (id: number | null) => void] {
  const read = () => {
    const m = window.location.hash.match(/^#\/tickets\/(\d+)/);
    return m ? Number(m[1]) : null;
  };
  const [id, setId] = useState<number | null>(read);
  useEffect(() => {
    const on = () => setId(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return [id, (next) => (window.location.hash = next ? `/tickets/${next}` : "")];
}

/** Per-tab identity (sessionStorage), so two tabs or two browsers can act as two different reviewers. */
function useReviewer(): [string, (n: string) => void] {
  const [name, setName] = useState(() => sessionStorage.getItem("reviewer") ?? "");
  return [name, (n) => (sessionStorage.setItem("reviewer", n), setName(n))];
}

export function App() {
  const live = useLiveUpdates();
  const [reviewer, setReviewer] = useReviewer();
  const [selected, setSelected] = useHashTicket();
  const [tab, setTab] = useState("review");
  const [showNew, setShowNew] = useState(false);
  const [view, setView] = useState<"queue" | "db">("queue");

  const tickets = useQuery({ queryKey: ["tickets"], queryFn: api.tickets, refetchInterval: 10_000 });

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const t of TABS) c[t.key] = (tickets.data ?? []).filter((r) => !t.statuses.length || t.statuses.includes(r.status)).length;
    return c;
  }, [tickets.data]);

  const rows = useMemo(() => {
    const t = TABS.find((x) => x.key === tab)!;
    const list = (tickets.data ?? []).filter((r) => !t.statuses.length || t.statuses.includes(r.status));
    return t.oldestFirst ? [...list].reverse() : list;
  }, [tickets.data, tab]);

  if (!reviewer) return <ReviewerGate onSave={setReviewer} />;

  return (
    <div className="app">
      <header className="topbar">
        <h1>Support Ops Console</h1>
        <span className={`live ${live ? "on" : "off"}`} title="Live updates from the server">
          {live ? "● Live" : "○ Reconnecting…"}
        </span>
        <nav className="views">
          <button className={view === "queue" ? "tab active" : "tab"} onClick={() => setView("queue")}>Queue</button>
          <button className={view === "db" ? "tab active" : "tab"} onClick={() => setView("db")}>Database (read-only)</button>
        </nav>
        <div className="spacer" />
        <button className="primary" onClick={() => setShowNew(true)}>
          + Simulate customer request
        </button>
        <span className="reviewer">
          Reviewing as <strong>{reviewer}</strong>{" "}
          <button className="link" onClick={() => setReviewer("")}>change</button>
        </span>
      </header>

      {view === "db" ? (
        <main className="db-main">
          <DatabaseView reviewer={reviewer} />
        </main>
      ) : (
      <main className="layout">
        <section className="queue" aria-label="Ticket queue">
          <nav className="tabs">
            {TABS.map((t) => (
              <button key={t.key} className={t.key === tab ? "tab active" : "tab"} onClick={() => setTab(t.key)}>
                {t.label} <span className="count">{counts[t.key] ?? 0}</span>
              </button>
            ))}
          </nav>
          {tickets.isError && <div className="banner bad">Could not load tickets: {(tickets.error as Error).message}</div>}
          {tickets.isLoading && <p className="muted pad">Loading…</p>}
          {!tickets.isLoading && rows.length === 0 && <p className="muted pad">Nothing here.</p>}
          <ul className="rows">
            {rows.map((r) => (
              <QueueItem key={r.id} row={r} active={r.id === selected} onClick={() => setSelected(r.id)} />
            ))}
          </ul>
        </section>

        <section className="detail" aria-label="Ticket detail">
          {selected ? (
            <TicketPanel key={selected} ticketId={selected} reviewer={reviewer} />
          ) : (
            <div className="empty">
              <p>Select a ticket to review.</p>
              <p className="muted">
                Escalations wait in <strong>Needs review</strong> (oldest first). Nothing the agent proposes is executed until a
                reviewer approves it.
              </p>
            </div>
          )}
        </section>
      </main>
      )}

      {showNew && (
        <NewRequest
          onClose={() => setShowNew(false)}
          onCreated={(id) => {
            setShowNew(false);
            setView("queue");
            setTab("all");
            setSelected(id);
          }}
        />
      )}
    </div>
  );
}

function QueueItem({ row, active, onClick }: { row: QueueRow; active: boolean; onClick: () => void }) {
  const badge = decisionBadge(row);
  return (
    <li className={active ? "row active" : "row"} onClick={onClick}>
      <div className="row-head">
        <span className="id">#{row.id}</span>
        <span className={`badge ${badge.tone}`}>{badge.label}</span>
        <span className="muted small right">{ago(row.createdAt)}</span>
      </div>
      <div className="row-msg">{row.message}</div>
      <div className="muted small">
        {row.customer.name} · {row.customer.email}
      </div>
      {row.status === "pending_review" && row.escalationReason && <div className="reason">{row.escalationReason}</div>}
      {row.status !== "pending_review" && row.resolution && <div className="muted small">{row.resolution}</div>}
    </li>
  );
}

function ReviewerGate({ onSave }: { onSave: (n: string) => void }) {
  const [v, setV] = useState("");
  return (
    <div className="gate">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (v.trim()) onSave(v.trim());
        }}
      >
        <h1>Support Ops Console</h1>
        <p>Enter your name. It is recorded on every approval and rejection you make.</p>
        <input autoFocus value={v} onChange={(e) => setV(e.target.value)} placeholder="Your name" maxLength={40} />
        <button className="primary" type="submit" disabled={!v.trim()}>
          Start reviewing
        </button>
        <p className="muted small">Demo identity only — no password. Each tab is its own reviewer: use two tabs or browsers with different names to test concurrent review.</p>
      </form>
    </div>
  );
}
