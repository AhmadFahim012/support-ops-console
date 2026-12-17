/**
 * Final ticket status is decided HERE, in code, from what actually happened during the run — not from what the
 * model claims. The model's submit_resolution is an input, never the authority.
 *
 *   any pending proposal                       -> escalated (a human must approve before anything executes)
 *   agent called escalate_to_human             -> escalated
 *   no submission (loop limit, error, refusal) -> escalated
 *   model says "escalated"                     -> escalated
 *   model says "declined" but no policy check
 *     actually refused anything                -> escalated (an unexplained decline needs a human)
 *   otherwise ("answered" / justified "declined") -> auto_resolved
 */
import { formatCents } from "../lib/money.js";
import type { RunState } from "./tools.js";

export type Outcome =
  | { status: "pending_review"; outcome: "escalated"; escalationReason: string; resolution: string }
  | { status: "auto_resolved"; outcome: "answered" | "declined"; escalationReason: null; resolution: string };

const describeProposal = (p: RunState["proposals"][number]) => {
  const what = p.type === "cancel" ? "cancellation" : p.type;
  const amount = p.amountCents ? ` of ${formatCents(p.amountCents)}` : "";
  return `${what}${amount} for order ${p.orderId}`;
};

export function decideOutcome(state: RunState, failure?: string): Outcome {
  const escalate = (escalationReason: string, resolution: string): Outcome => ({
    status: "pending_review",
    outcome: "escalated",
    escalationReason,
    resolution,
  });

  if (state.proposals.length > 0) {
    const list = state.proposals.map(describeProposal).join("; ");
    return escalate(`Approval required: agent proposed ${list}.`, `Escalated: proposed ${list}`);
  }
  if (state.escalations.length > 0) {
    return escalate(`Agent escalated: ${state.escalations.join(" | ")}`, "Escalated to a human by the agent");
  }
  if (failure || !state.submission) {
    const why = failure ?? "Agent did not finish with a decision.";
    return escalate(`Agent could not complete: ${why}`, "Escalated: agent did not complete");
  }
  const s = state.submission;
  if (s.decision === "escalated") {
    return escalate(`Agent escalated: ${s.reasoning}`, "Escalated to a human by the agent");
  }
  if (s.decision === "declined") {
    if (state.refusals.length === 0) {
      return escalate(
        "Agent wanted to decline, but no policy check refused anything — a human should confirm.",
        "Escalated: unverified decline",
      );
    }
    const codes = [...new Set(state.refusals.map((r) => r.code))].join(", ");
    return { status: "auto_resolved", outcome: "declined", escalationReason: null, resolution: `Declined by policy (${codes})` };
  }
  return { status: "auto_resolved", outcome: "answered", escalationReason: null, resolution: "Answered automatically" };
}
