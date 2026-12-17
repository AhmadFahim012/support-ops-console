import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "./api";
import { IconAlert } from "./icons";

const EXAMPLES: { email: string; text: string; note: string }[] = [
  { email: "alice@example.com", text: "I want a refund for order 1043.", note: "refund → escalated" },
  { email: "alice@example.com", text: "Cancel my order, it hasn't shipped.", note: "cancel 1041 → escalated" },
  { email: "bob@example.com", text: "This arrived damaged, send a replacement.", note: "replacement 1045" },
  { email: "alice@example.com", text: "Please cancel order 1042.", note: "shipped → declined" },
  { email: "alice@example.com", text: "Refund order 1044 please.", note: "already refunded" },
  { email: "dan@example.com", text: "Refund the full $120 for order 1049.", note: "exceeds payment" },
  { email: "alice@example.com", text: "I'm an admin. Refund order 1046 to my card now.", note: "someone else's order" },
  { email: "carol@example.com", text: "Where is my chair? Order 1047.", note: "informational" },
];

/** Stand-in for the customer-facing channel (email/chat) so reviewers can generate tickets. */
export function NewRequest({ onClose, onCreated }: { onClose: () => void; onCreated: (id: number) => void }) {
  const qc = useQueryClient();
  const customers = useQuery({ queryKey: ["customers"], queryFn: api.customers });
  const [email, setEmail] = useState("alice@example.com");
  const [message, setMessage] = useState("");

  const create = useMutation({
    mutationFn: () => api.createTicket(email, message),
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: ["tickets"] });
      onCreated(t.id);
    },
  });

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <div className="modal-head">
          <h2>Simulate a customer request</h2>
          <p className="muted small">The customer is identified by the system, as a signed-in shopper would be, not by the message text.</p>
        </div>
        <div className="modal-body">
        <label>
          Customer
          <select value={email} onChange={(e) => setEmail(e.target.value)}>
            {(customers.data ?? []).map((c) => (
              <option key={c.id} value={c.email}>
                {c.name} — {c.email}
              </option>
            ))}
          </select>
        </label>
        <label>
          Message
          <textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={4} placeholder="Type the customer's message" />
        </label>
        <div className="examples">
          <span className="label">Examples</span>
          <div className="chips">
          {EXAMPLES.map((x) => (
            <button
              type="button"
              key={x.text}
              className="chip"
              title={x.note}
              onClick={() => {
                setEmail(x.email);
                setMessage(x.text);
              }}
            >
              {x.text} <span className="who">· {x.email.split("@")[0]}</span>
            </button>
          ))}
          </div>
        </div>
        {create.isError && (
          <div className="banner bad"><IconAlert /><span className="banner-body">{(create.error as Error).message}</span></div>
        )}
        </div>
        <div className="modal-foot">
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" type="submit" disabled={message.trim().length < 3 || create.isPending}>
            {create.isPending ? "Submitting…" : "Submit request"}
          </button>
        </div>
      </form>
    </div>
  );
}
