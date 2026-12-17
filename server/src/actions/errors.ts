import type { GuardrailCode } from "./guardrails.js";

/** Raised when a guarded action is refused (by application rules or by a database constraint). */
export class GuardrailError extends Error {
  constructor(
    readonly code: GuardrailCode,
    message: string,
  ) {
    super(message);
    this.name = "GuardrailError";
  }
}

/** Postgres SQLSTATE of an error, unwrapping driver/ORM wrappers (Drizzle puts the pg error in `cause`). */
export function pgErrorCode(err: unknown): string | undefined {
  let e: unknown = err;
  for (let depth = 0; e && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

export function pgErrorMessage(err: unknown): string {
  let e: unknown = err;
  for (let depth = 0; e && depth < 5; depth++) {
    if ((e as { code?: unknown }).code && e instanceof Error) return e.message;
    e = (e as { cause?: unknown }).cause;
  }
  return err instanceof Error ? err.message : String(err);
}

export const PG_UNIQUE_VIOLATION = "23505";
export const PG_CHECK_VIOLATION = "23514";
