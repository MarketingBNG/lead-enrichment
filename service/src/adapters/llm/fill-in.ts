/**
 * Fill-in for an incomplete structured answer (sections missing, nested in another section, sent as text...).
 * Instead of paying for the research again, the same conversation is continued: the searches already made stay in it,
 * and the answer is asked for in parts, each part with a strict tool so the API guarantees its shape. The whole research
 * form is too large for one strict tool (the API refuses its grammar); each part fits. Tested 5 Dec 2026 on Haiku 5.5.
 *
 * Forced tool_choice is used where the model allows it (it then cannot search again). Models that refuse forced tool
 * use get "auto" plus an instruction; no part call then counts as a failed fill-in.
 */
import type Anthropic from "@anthropic-ai/sdk";
import type { JsonSchema } from "./zod-to-json.js";
import { fromStrictInput, pickSchema, toStrictSchema } from "./strict-schema.js";

export const FILL_TOOL = "submit_part";

/** The research form in parts small enough for strict mode (each compiled on the API; the whole form does not). */
export const RESEARCH_FILL_PARTS: string[][] = [
  ["company", "poc", "contacts", "triggers", "financeTeam", "outreach"],
  ["details", "verification", "sources", "confidence"],
];

/** Added to the request: the instructions talk about null, the strict form has none. */
export const STRICT_NOTE = 'This form has no null values: wherever the instructions say null, use "" for text and 0 for numbers.';

export interface FillInClient {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface FillInArgs {
  client: FillInClient;
  model: string;
  system: string;
  maxTokens: number;
  /** The tools of the original request. Kept: the conversation refers to them. */
  tools: unknown[];
  /** The conversation up to and including the incomplete assistant answer (its tool calls are answered with tool_results). */
  messages: Anthropic.MessageParam[];
  /** JSON schema of the whole answer (object). */
  schema: JsonSchema;
  parts: string[][];
  /** Forced tool_choice (only where the model allows it). */
  force: boolean;
  onUsage?: (usage: Anthropic.Message["usage"], part: number) => void | Promise<void>;
}

export type FillInResult = { ok: true; input: Record<string, unknown> } | { ok: false; reason: string };

/** The whole answer from its parts (blanks turned back into null), or why it could not be filled in. Never throws. */
export async function fillIn(a: FillInArgs): Promise<FillInResult> {
  // Every tool call of the incomplete answer needs a tool_result right after it (server tool calls already have theirs).
  const last = a.messages.at(-1);
  const callIds = last?.role === "assistant" && Array.isArray(last.content)
    ? (last.content as Array<{ type?: string; id?: string }>).filter((b) => b?.type === "tool_use" && typeof b.id === "string").map((b) => b.id!)
    : [];
  const one = async (keys: string[], i: number): Promise<Record<string, unknown> | string> => {
    const tool = { name: FILL_TOOL, description: `Submit these sections of the answer: ${keys.join(", ")}.`, strict: true, input_schema: toStrictSchema(pickSchema(a.schema, keys)) };
    const ask: unknown[] = [
      ...callIds.map((id) => ({ type: "tool_result", tool_use_id: id, is_error: true, content: "The answer was incomplete: sections were missing or in the wrong place." })),
      { type: "text", text: `Using what your searches above found (do not search again), submit these sections with the \`${FILL_TOOL}\` tool: ${keys.join(", ")}. ${STRICT_NOTE}` },
    ];
    let res: Anthropic.Message;
    try {
      res = await a.client.messages.create({
        model: a.model, max_tokens: a.maxTokens, system: a.system,
        tools: [...a.tools, tool] as unknown as Anthropic.ToolUnion[],
        tool_choice: a.force ? { type: "tool", name: FILL_TOOL } : { type: "auto" },
        // No prompt caching: each part has its own strict tool, so the cached prefix (tools come first) is never reused.
        messages: [...a.messages, { role: "user", content: ask as Anthropic.ContentBlockParam[] }],
      } as Anthropic.MessageCreateParamsNonStreaming);
    } catch (err) {
      return `part ${i + 1}: ${String((err as Error)?.message ?? err).slice(0, 200)}`;
    }
    try { await a.onUsage?.(res.usage, i); } catch { /* spend logging must not lose the answer */ }
    const call = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === FILL_TOOL);
    if (!call || res.stop_reason === "max_tokens") return `part ${i + 1}: ${call ? "cut short (max_tokens)" : `no ${FILL_TOOL} call (stop: ${res.stop_reason})`}`;
    const input = call.input as Record<string, unknown> | null;
    if (!input || typeof input !== "object" || Array.isArray(input)) return `part ${i + 1}: empty input`;
    return Object.fromEntries(keys.filter((k) => Object.hasOwn(input, k)).map((k) => [k, input[k]]));
  };
  const got = await Promise.all(a.parts.map((keys, i) => one(keys, i)));
  const bad = got.filter((g): g is string => typeof g === "string");
  if (bad.length) return { ok: false, reason: bad.join("; ") };
  const merged = Object.fromEntries(got.flatMap((g) => Object.entries(g as Record<string, unknown>)));
  return { ok: true, input: fromStrictInput(merged, a.schema) as Record<string, unknown> };
}
