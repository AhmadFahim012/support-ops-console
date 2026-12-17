import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { actionLabel, dateTime, decisionBadge, money, time } from "./format";
import type { Action, DecisionResponse, OrderView, Run, TicketDetail } from "./types";

export function TicketPanel({ ticketId, reviewer }: { ticketId: number; reviewer: string }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["ticket", ticketId],
    queryFn: () => api.ticket(ticketId),
    // Fast polling while the agent works; slow fallback otherwise (live events trigger refetches immediately).
    refetchInterval: (query) => {
      const s = query.state.data?.ticket.status;
      return s === "queued" || s === "processing" ? 1500 : 15_000;
    },
  });

  const [result, setResult] = useState<DecisionResponse | null>(null);
  const changeNotice = useExternalChangeNotice(q.data);

  const decide = useMutation({
    mutationFn: (v: { kind: "approve" | "reject" | "close"; id: number; note?: string }) =>
      api.decide(v.kind, v.id, { reviewer, note: v.note || undefined, expectedVersion: q.data!.ticket.version }),
    onSuccess: (res) => {
      changeNotice.markOwn(res.ticket?.ticket.version);
      if (res.ticket) qc.setQueryData(["ticket", ticketId], res.ticket);
      void qc.invalidateQueries({ queryKey: ["tickets"] });
      setResult(res);
    },
  });

  if (q.isLoading) return <p className="muted pad">Loading ticket…</p>;
  if (q.isError || !q.data) return <div className="banner bad">Could not load ticket: {(q.error as Error)?.message}</div>;

  const d = q.data;
  const t = d.ticket;
  const badge = decisionBadge({ status: t.status, resolution: t.resolution, action: d.actions.at(-1) ?? null });
  const lastRun = d.runs.at(-1);
  const pending = d.actions.find((a) => a.status === "pending");
  const busy = decide.isPending;

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>Ticket #{t.id}</h2>
        <span className={`badge ${badge.tone}`}>{badge.label}</span>
        <span className="muted small right">
          v{t.version} · received {dateTime(t.createdAt)}
        </span>
      </div>

      {changeNotice.text && (
        <div className="banner info" role="status">
          {changeNotice.text} The view below is the current state.
          <button className="link" onClick={changeNotice.dismiss}>dismiss</button>
        </div>
      )}
      {result && <DecisionResult res={result} onDismiss={() => setResult(null)} />}
      {decide.isError && <div className="banner bad">{(decide.error as Error).message}</div>}

      <div className="card">
        <div className="muted small">
          From <strong>{d.customer.name}</strong> &lt;{d.customer.email}&gt; (verified requester)
        </div>
        <blockquote>{t.message}</blockquote>
      </div>

      {(t.status === "queued" || t.status === "processing") && (
        <div className="card">
          <p>
            <span className="spinner" /> The agent is working on this ticket… steps appear below as they happen.
          </p>
        </div>
      )}

      {/* ---------------- Decision: what the AI decided, why, and what the human can do ---------------- */}
      {t.status !== "queued" && t.status !== "processing" && (
        <div className={`card decision ${t.status === "pending_review" ? "attention" : ""}`}>
          <h3>Agent decision</h3>
          <p>
            <strong>{lastRun?.outcome ? outcomeText(lastRun.outcome) : "—"}</strong>
            {t.escalationReason && <> — {t.escalationReason}</>}
            {!t.escalationReason && t.resolution && <> — {t.resolution}</>}
          </p>

          {d.actions.map((a) => (
            <ActionBox
              key={a.id}
              action={a}
              detail={d}
              busy={busy}
              onDecide={(kind, note) => decide.mutate({ kind, id: a.id, note })}
            />
          ))}

          {t.status === "pending_review" && !pending && (
            <CloseBox busy={busy} onClose={(note) => decide.mutate({ kind: "close", id: t.id, note })} />
          )}
        </div>
      )}

      {lastRun && (lastRun.reasoning || lastRun.customerReply || lastRun.error) && (
        <div className="card">
          <h3>Agent reasoning</h3>
          {lastRun.reasoning ? <p className="prewrap">{lastRun.reasoning}</p> : <p className="muted">No reasoning recorded.</p>}
          {lastRun.error && <div className="banner bad">Run error: {lastRun.error}</div>}
          {lastRun.customerReply && (
            <>
              <h4>Drafted reply to customer</h4>
              <p className="prewrap reply">{lastRun.customerReply}</p>
            </>
          )}
        </div>
      )}

      {d.relatedOrders.length > 0 && (
        <div className="card">
          <h3>Order information (current)</h3>
          {d.relatedOrders.map((o) =>
            o.foreign ? (
              <div key={o.id} className="banner warn">
                Order {o.id} belongs to a different customer. Its details are hidden; the agent could not act on it.
              </div>
            ) : (
              <OrderCard key={o.id} order={o} />
            ),
          )}
        </div>
      )}

      {d.runs.map((r) => (
        <Trace key={r.id} run={r} defaultOpen={t.status === "processing"} />
      ))}

      <details className="card">
        <summary>
          <h3 className="inline">Audit log</h3> <span className="muted small">({d.events.length} events)</span>
        </summary>
        <ul className="timeline">
          {d.events.map((e) => (
            <li key={e.id}>
              <span className="muted small">{time(e.createdAt)}</span> <code>{e.actor}</code> {e.event.replaceAll("_", " ")}
              {e.details && <pre className="json">{JSON.stringify(e.details, null, 2)}</pre>}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

const outcomeText = (o: string) =>
  o === "escalated" ? "Escalated to a human" : o === "declined" ? "Auto-resolved: declined by policy" : "Auto-resolved: answered";

// ---------------------------------------------------------------------------------------------------------------

function ActionBox({
  action: a,
  detail,
  busy,
  onDecide,
}: {
  action: Action;
  detail: TicketDetail;
  busy: boolean;
  onDecide: (kind: "approve" | "reject", note: string) => void;
}) {
  const [note, setNote] = useState("");
  const order = detail.relatedOrders.find((o): o is OrderView => o.id === a.orderId && !o.foreign);
  const warnings = order && a.status === "pending" ? precheck(a, order) : [];
  const competing = detail.competingActions.filter((c) => c.orderId === a.orderId);

  return (
    <div className={`action-box ${a.status}`}>
      <div className="action-title">
        <span className="muted small">Proposed action #{a.id}</span>
        <div className="big">{actionLabel(a.type, a.amountCents, a.orderId)}</div>
        {order?.payment && (
          <div className="muted small">
            Paid {money(order.payment.amountCents)} ({order.payment.method}) of {money(order.totalCents)} order total · existing refund:{" "}
            {order.refund ? money(order.refund.amountCents) : "none"} · order status: {order.status}
          </div>
        )}
      </div>
      <p>
        <span className="muted small">Agent's justification:</span>
        <br />
        {a.rationale}
      </p>

      {warnings.map((w) => (
        <div key={w} className="banner bad">⚠ {w}</div>
      ))}
      {competing.length > 0 && (
        <div className="banner warn">
          ⚠ Another pending proposal exists for order {a.orderId} (ticket{competing.length > 1 ? "s" : ""}{" "}
          {competing.map((c) => (
            <a key={c.id} href={`#/tickets/${c.ticketId}`}>#{c.ticketId} </a>
          ))}
          ). Only one refund per order can succeed.
        </div>
      )}

      {a.status === "pending" ? (
        <>
          <input
            className="note"
            placeholder="Decision note (optional, saved in the audit log)"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={1000}
          />
          <div className="actions-row">
            <button className="approve" disabled={busy} onClick={() => onDecide("approve", note)}>
              {busy ? "Working…" : `Approve: ${actionLabel(a.type, a.amountCents, a.orderId)}`}
            </button>
            <button className="reject" disabled={busy} onClick={() => onDecide("reject", note)}>
              Reject
            </button>
          </div>
          <p className="muted small">
            Approval executes immediately. The server re-checks every policy against the order's current state and refuses if anything
            changed.
          </p>
        </>
      ) : (
        <div className="decided">
          <strong>{a.status === "executed" ? "✓ Executed" : a.status === "rejected" ? "✗ Rejected" : a.status === "failed" ? "⚠ Blocked at execution" : a.status}</strong>
          {a.decidedBy && (
            <>
              {" "}by <strong>{a.decidedBy}</strong> at {dateTime(a.decidedAt)}
            </>
          )}
          {a.decisionNote && <div>Note: {a.decisionNote}</div>}
          {a.executionError && <div className="bad-text">{a.executionError}</div>}
        </div>
      )}
    </div>
  );
}

/** Client-side hints only; the server's guardrails are authoritative and re-run on approval. */
function precheck(a: Action, o: OrderView): string[] {
  const w: string[] = [];
  if ((a.type === "refund" || a.type === "cancel") && o.refund) w.push(`Order ${o.id} already has a refund of ${money(o.refund.amountCents)} — approval will be refused.`);
  if (a.type === "cancel" && (o.status === "shipped" || o.status === "delivered")) w.push(`Order ${o.id} has already ${o.status === "shipped" ? "shipped" : "been delivered"} — cancellation will be refused.`);
  if (a.type === "refund" && a.amountCents && o.payment && a.amountCents > o.payment.amountCents) w.push("Amount exceeds what was paid — approval will be refused.");
  if (a.type === "replacement" && o.replacement) w.push("A replacement was already sent — approval will be refused.");
  return w;
}

function CloseBox({ busy, onClose }: { busy: boolean; onClose: (note: string) => void }) {
  const [note, setNote] = useState("");
  return (
    <div className="action-box pending">
      <p>No executable action was proposed. Handle the request (e.g. reply to the customer), then close the escalation.</p>
      <input className="note" placeholder="Resolution note (required)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="actions-row">
        <button className="approve" disabled={busy || note.trim().length < 3} onClick={() => onClose(note)}>
          Close escalation
        </button>
      </div>
    </div>
  );
}

function DecisionResult({ res, onDismiss }: { res: DecisionResponse; onDismiss: () => void }) {
  const tone = res.outcome === "executed" || res.outcome === "rejected" || res.outcome === "closed" ? "ok" : res.outcome === "blocked" ? "bad" : "warn";
  const title: Record<DecisionResponse["outcome"], string> = {
    executed: "Done.",
    rejected: "Rejected.",
    closed: "Closed.",
    blocked: "Approval blocked — nothing was executed.",
    conflict: "Someone else already decided this — your click did nothing.",
    stale: "This ticket changed while you were looking — your click did nothing.",
    has_pending_action: "Decide the proposed action first.",
    not_found: "Not found.",
  };
  return (
    <div className={`banner ${tone}`} role="alert">
      <strong>{title[res.outcome]}</strong> {res.message}
      <button className="link" onClick={onDismiss}>dismiss</button>
    </div>
  );
}

function OrderCard({ order: o }: { order: OrderView }) {
  return (
    <div className="order">
      <div className="order-head">
        <strong>Order {o.id}</strong> <span className={`badge ${o.status === "cancelled" ? "bad" : "muted"}`}>{o.status}</span>
      </div>
      <table>
        <tbody>
          <tr><th>Placed</th><td>{dateTime(o.placedAt)}</td><th>Shipped</th><td>{dateTime(o.shippedAt)}</td></tr>
          <tr><th>Delivered</th><td>{dateTime(o.deliveredAt)}</td><th>Cancelled</th><td>{dateTime(o.cancelledAt)}</td></tr>
          <tr><th>Order total</th><td>{money(o.totalCents)}</td><th>Paid</th><td>{o.payment ? `${money(o.payment.amountCents)} (${o.payment.method})` : "—"}</td></tr>
          <tr>
            <th>Refund</th>
            <td>{o.refund ? `${money(o.refund.amountCents)} by ${o.refund.createdBy}, ${dateTime(o.refund.createdAt)}` : "none"}</td>
            <th>Replacement</th>
            <td>{o.replacement ? `sent ${dateTime(o.replacement.createdAt)}` : "none"}</td>
          </tr>
        </tbody>
      </table>
      <ul className="items">
        {o.items.map((i) => (
          <li key={i.id}>{i.quantity} × {i.name} <span className="muted">({i.sku})</span> — {money(i.unitPriceCents)}</li>
        ))}
      </ul>
    </div>
  );
}

function Trace({ run, defaultOpen }: { run: Run; defaultOpen: boolean }) {
  return (
    <details className="card" open={defaultOpen}>
      <summary>
        <h3 className="inline">Agent trace — run #{run.id}</h3>{" "}
        <span className="muted small">
          {run.model} · {run.status} · {run.iterations} LLM calls · {run.promptTokens + run.completionTokens} tokens
        </span>
      </summary>
      <ol className="trace">
        {run.steps.map((s) =>
          s.kind === "llm" ? (
            <li key={s.id} className="llm">
              <span className="muted small">LLM ({s.latencyMs} ms)</span>{" "}
              {s.content ? <span className="prewrap">{s.content}</span> : <span className="muted">→ chose tools</span>}
            </li>
          ) : (
            <li key={s.id} className={s.ok ? "tool ok" : "tool refused"}>
              <code>{s.toolName}</code>(<code>{JSON.stringify(s.arguments)}</code>){" "}
              {s.ok ? <span className="ok-text">ok</span> : <span className="bad-text">refused: {String(s.result?.code ?? "")}</span>}
              <details>
                <summary className="muted small">result</summary>
                <pre className="json">{JSON.stringify(s.result, null, 2)}</pre>
              </details>
            </li>
          ),
        )}
      </ol>
    </details>
  );
}

/**
 * Detects changes to the ticket made by someone else (another reviewer, the agent) while this reviewer is looking,
 * and says so explicitly — the data itself is already refreshed by the live query.
 */
function useExternalChangeNotice(d: TicketDetail | undefined) {
  const seen = useRef<number | null>(null);
  const own = useRef<number | null>(null);
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    if (!d) return;
    const v = d.ticket.version;
    if (seen.current !== null && v > seen.current && v !== own.current) {
      const last = d.events.at(-1);
      const who = last ? `${last.actor.replace("reviewer:", "")} — ${last.event.replaceAll("_", " ")}` : "another user";
      setText(`Updated at ${time(d.ticket.updatedAt)} by ${who}.`);
    }
    seen.current = v;
  }, [d]);

  return {
    text,
    dismiss: () => setText(null),
    markOwn: (v: number | undefined) => {
      if (v !== undefined) own.current = v;
    },
  };
}
