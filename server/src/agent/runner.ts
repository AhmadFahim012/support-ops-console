/**
 * The agent loop.
 *
 *   while not finished and iterations < MAX:
 *     ask the LLM (with the conversation so far and the tool specs)
 *     record the LLM step
 *     for each tool call the LLM chose: validate args, run the tool, record the step, feed the result back
 *     stop when the LLM has called submit_resolution
 *   decideOutcome() (code) sets the ticket status
 *
 * The sequence of tools is chosen by the model; nothing here hard-codes "look up then refund".
 * Every LLM response and tool execution is persisted to agent_steps as it happens, so a run can be reconstructed
 * from the database even if the process dies mid-run.
 */
import { eq, sql } from "drizzle-orm";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { audit } from "../actions/audit.js";
import { db } from "../db/client.js";
import { agentRuns, agentSteps, customers, tickets } from "../db/schema.js";
import type { LlmClient } from "./llm.js";
import { decideOutcome } from "./outcome.js";
import { SYSTEM_PROMPT, userMessage } from "./prompt.js";
import { TERMINAL_TOOL, TOOL_SPECS, executeTool, newRunState, type ToolContext } from "./tools.js";

export const MAX_ITERATIONS = 8;
const MAX_NUDGES = 1;

export type RunAgentResult = { runId: number; status: string; outcome: string };

export async function runAgentForTicket(ticketId: number, llm: LlmClient | null): Promise<RunAgentResult> {
  const [row] = await db
    .select({ ticket: tickets, customer: customers })
    .from(tickets)
    .innerJoin(customers, eq(customers.id, tickets.customerId))
    .where(eq(tickets.id, ticketId));
  if (!row) throw new Error(`Ticket ${ticketId} not found`);
  const { ticket, customer } = row;

  const [run] = await db
    .insert(agentRuns)
    .values({ ticketId, model: llm?.model ?? "none", status: "running" })
    .returning({ id: agentRuns.id });
  const runId = run!.id;

  const state = newRunState();
  const ctx: ToolContext = { ticketId, runId, customerId: customer.id, state };
  let seq = 0;
  let iterations = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let failure: string | undefined;

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userMessage(customer, ticket.message) },
  ];

  try {
    if (!llm) throw new Error("LLM is not configured (LLM_BASE_URL / LLM_API_KEY / LLM_MODEL).");
    let nudges = 0;

    while (!state.submission && iterations < MAX_ITERATIONS) {
      iterations++;
      const t0 = Date.now();
      const res = await llm.complete({ messages, tools: TOOL_SPECS });
      promptTokens += res.usage.promptTokens;
      completionTokens += res.usage.completionTokens;

      const toolCalls = (res.message.tool_calls ?? []).filter((c) => c.type === "function");
      await db.insert(agentSteps).values({
        runId,
        seq: seq++,
        kind: "llm",
        content: res.message.content ?? null,
        arguments: toolCalls.length ? toolCalls.map((c) => ({ id: c.id, name: c.function.name, arguments: c.function.arguments })) : null,
        result: { finishReason: res.finishReason, usage: res.usage, model: res.model },
        ok: 1,
        latencyMs: Date.now() - t0,
      });

      messages.push({
        role: "assistant",
        content: res.message.content ?? null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        // The model answered in prose instead of finishing properly. Remind it once, then give up (-> escalate).
        if (nudges++ >= MAX_NUDGES) break;
        messages.push({ role: "user", content: `Please finish by calling ${TERMINAL_TOOL}.` });
        continue;
      }

      for (const call of toolCalls) {
        const t1 = Date.now();
        const { args, result } = await executeTool(call.function.name, call.function.arguments, ctx);
        await db.insert(agentSteps).values({
          runId,
          seq: seq++,
          kind: "tool",
          toolName: call.function.name,
          toolCallId: call.id,
          arguments: args as object,
          result,
          ok: result.ok ? 1 : 0,
          latencyMs: Date.now() - t1,
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (!state.submission && iterations >= MAX_ITERATIONS) failure = `Stopped after ${MAX_ITERATIONS} iterations without a decision.`;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }

  const decision = decideOutcome(state, failure);

  await db.transaction(async (tx) => {
    await tx
      .update(agentRuns)
      .set({
        status: failure ? "failed" : "completed",
        outcome: decision.outcome,
        reasoning: state.submission?.reasoning ?? null,
        customerReply: state.submission?.customerReply ?? null,
        iterations,
        promptTokens,
        completionTokens,
        error: failure ?? null,
        finishedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId));
    await tx
      .update(tickets)
      .set({
        status: decision.status,
        resolution: decision.resolution,
        escalationReason: decision.escalationReason,
        version: sql`${tickets.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(tickets.id, ticketId));
    await audit(tx, {
      ticketId,
      actor: "agent",
      event: "agent_run_finished",
      details: {
        runId,
        modelDecision: state.submission?.decision ?? null,
        finalStatus: decision.status,
        outcome: decision.outcome,
        proposals: state.proposals,
        refusals: state.refusals,
        error: failure ?? null,
      },
    });
  });

  return { runId, status: decision.status, outcome: decision.outcome };
}
