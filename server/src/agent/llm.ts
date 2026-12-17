/**
 * Thin LLM abstraction. Production uses any OpenAI-compatible Chat Completions endpoint (configured by env);
 * tests inject a scripted fake. The agent loop depends only on this interface.
 */
import OpenAI from "openai";
import type {
  ChatCompletionMessage,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { env } from "../config.js";

export type LlmRequest = { messages: ChatCompletionMessageParam[]; tools: ChatCompletionTool[] };
export type LlmResponse = {
  message: ChatCompletionMessage;
  finishReason: string | null;
  model: string;
  usage: { promptTokens: number; completionTokens: number };
};

export interface LlmClient {
  readonly model: string;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export class OpenAiCompatibleClient implements LlmClient {
  private readonly client: OpenAI;
  constructor(
    readonly model: string,
    baseURL: string,
    apiKey: string,
  ) {
    this.client = new OpenAI({ baseURL, apiKey, timeout: 60_000, maxRetries: 2 });
  }

  async complete({ messages, tools }: LlmRequest): Promise<LlmResponse> {
    const res = await this.client.chat.completions.create({
      model: this.model,
      messages,
      tools,
      tool_choice: "auto",
      temperature: 0, // decisions about money should be as deterministic as the provider allows
    });
    const choice = res.choices[0];
    if (!choice) throw new Error("LLM returned no choices");
    return {
      message: choice.message,
      finishReason: choice.finish_reason ?? null,
      model: res.model ?? this.model,
      usage: { promptTokens: res.usage?.prompt_tokens ?? 0, completionTokens: res.usage?.completion_tokens ?? 0 },
    };
  }
}

/** Returns the configured client, or null when the LLM env vars are missing (tickets then escalate to humans). */
export function createLlmFromEnv(): LlmClient | null {
  if (!env.LLM_BASE_URL || !env.LLM_API_KEY || !env.LLM_MODEL) return null;
  return new OpenAiCompatibleClient(env.LLM_MODEL, env.LLM_BASE_URL, env.LLM_API_KEY);
}
