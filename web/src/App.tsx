import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api } from "./api";
import { DatabaseView } from "./DatabaseView";
import { ago, decisionBadge, initials } from "./format";
import { useLiveUpdates } from "./live";
import { IconDatabase, IconInbox, IconPlus, IconShield } from "./icons";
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
        <div className="brand">
          <span className="logo"><IconShield size={16} /></span>
          <h1>Support Ops Console</h1>
        </div>
        <span className="divider" />
        <nav className="segmented" aria-label="View">
          <button className={view === "queue" ? "active" : ""} onClick={() => setView("queue")}>
            <IconInbox size={15} /> Queue
          </button>
          <button className={view === "db" ? "active" : ""} onClick={() => setView("db")}>
            <IconDatabase size={15} /> Database (read-only)
          </button>
        </nav>
        <span className={`live ${live ? "on" : "off"}`} title="Live updates from the server">
          {live ? "Live" : "Reconnecting…"}
        </span>
        <div className="spacer" />
        <button className="primary" onClick={() => setShowNew(true)}>
          <IconPlus size={15} /> Simulate customer request
        </button>
        <span className="divider" />
        <div className="user">
          <span className="avatar" aria-hidden>{initials(reviewer)}</span>
          <span className="user-meta">
            <span className="muted small">Reviewing as</span>
            <span>
              <strong>{reviewer}</strong> <button className="link small" onClick={() => setReviewer("")}>Switch</button>
            </span>
          </span>
        </div>
      </header>

      {view === "db" ? (
        <main className="db-main">
          <DatabaseView reviewer={reviewer} />
        </main>
      ) : (
      <main className="layout">
        <section className="queue" aria-label="Ticket queue">
          <div className="queue-head">
          <div className="queue-title">
            <h2>Requests</h2>
            <span className="muted small">{(tickets.data ?? []).length} total</span>
          </div>
          <nav className="tabs">
            {TABS.map((t) => (
              <button key={t.key} className={t.key === tab ? "tab active" : "tab"} onClick={() => setTab(t.key)}>
                {t.label} <span className="count">{counts[t.key] ?? 0}</span>
              </button>
            ))}
          </nav>
          </div>
          {tickets.isError && <div className="banner bad">Could not load tickets: {(tickets.error as Error).message}</div>}
          {tickets.isLoading && <p className="muted pad">Loading…</p>}
          {!tickets.isLoading && rows.length === 0 && (
            <div className="empty-list">
              <IconInbox size={22} />
              <span>{tab === "review" ? "No escalations waiting. All caught up." : "No requests here yet."}</span>
            </div>
          )}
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
              <span className="empty-icon"><IconInbox size={24} /></span>
              <h2>Select a request to review</h2>
              <p className="muted">
                Escalations wait in <strong>Needs review</strong>, oldest first. Nothing the agent proposes is executed until a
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
        <span className={`dot ${badge.tone}`} aria-hidden />
        <span className="row-name">{row.customer.name}</span>
        <span className="id">#{row.id}</span>
        <span className="muted small right">{ago(row.createdAt)}</span>
      </div>
      <div className="row-msg">{row.message}</div>
      <div className="row-foot">
        <span className={`badge ${badge.tone}`}>{badge.label}</span>
      </div>
      {row.status === "pending_review" && row.escalationReason && <div className="reason">{row.escalationReason}</div>}
      {row.status !== "pending_review" && row.resolution && <div className="resolution">{row.resolution}</div>}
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
        <span className="logo"><IconShield size={20} /></span>
        <div>
          <h1>Support Ops Console</h1>
          <p className="muted">Review what the AI agent proposes before anything is executed.</p>
        </div>
        <label className="field">
          Your name
          <input autoFocus value={v} onChange={(e) => setV(e.target.value)} placeholder="e.g. Jordan Lee" maxLength={40} />
        </label>
        <span className="muted small">Recorded on every approval and rejection you make.</span>
        <button className="primary lg" type="submit" disabled={!v.trim()}>
          Start reviewing
        </button>
        <p className="muted small fine">Demo identity only, no password. Each browser tab is its own reviewer: open two tabs with different names to test concurrent review.</p>
      </form>
    </div>
  );
}
