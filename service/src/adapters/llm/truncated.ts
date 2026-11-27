/** Thrown (when the caller asks for it) if the AI ran out of output room (stop_reason max_tokens) before giving a complete answer. */
export class LlmTruncatedError extends Error {
  readonly truncated = true;
  constructor(message: string, public readonly task: string) {
    super(message);
    this.name = "LlmTruncatedError";
  }
}

export const isTruncated = (err: unknown): boolean => !!err && typeof err === "object" && (err as { truncated?: unknown }).truncated === true;
