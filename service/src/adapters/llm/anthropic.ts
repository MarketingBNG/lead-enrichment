/**
 * LlmPort on the Anthropic Messages API (@anthropic-ai/sdk).
 * Docs: https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview
 *
 * structured(): Claude is given exactly one tool whose input_schema is derived from the zod schema,
 * and must answer by calling it. Forced tool_choice ({type:"tool"}) returns HTTP 400 on
 * claude-opus-5-5, claude-sonnet-5-5 and claude-fable-5-1 (the configured default is claude-sonnet-5-5),
 * so for those models we use tool_choice "auto" + an explicit instruction, and treat "no tool call"
 * as a validation failure. Older models get the forced tool_choice.
 * The tool input is validated with zod; on failure we retry ONCE with the errors fed back
 * as an is_error tool_result, then throw LlmValidationError.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";
import type { LlmPort, Logger } from "../../ports/index.js";
import { zodToJsonSchema } from "./zod-to-json.js";

/** The subset of the SDK client we use; injectable for tests. */
export interface MessagesClient {
  messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> };
}

export interface AnthropicLlmOptions {
  apiKey: string;
  model: string;
  log: Logger;
  /** SDK-level HTTP retries (429/5xx). Default 2. */
  maxRetries?: number;
  /** Override for tests. */
  clientFactory?: (o: { apiKey: string; maxRetries: number }) => MessagesClient;
  /** Override auto-detection of whether forced tool_choice is allowed for the model. */
  forceToolChoice?: boolean;
}

export class LlmValidationError extends Error {
  constructor(message: string, public readonly task: string, public readonly issues: string[]) {
    super(message);
    this.name = "LlmValidationError";
  }
}

const NO_FORCED_TOOL = /^claude-(opus-5-5|sonnet-5-5|fable-5-1|mythos-5-1)/;
const TOOL_NAME = "submit_output";

export function createAnthropicLlm(opts: AnthropicLlmOptions): LlmPort {
  const maxRetries = opts.maxRetries ?? 2;
  const client: MessagesClient = opts.clientFactory
    ? opts.clientFactory({ apiKey: opts.apiKey, maxRetries })
    : (new Anthropic({ apiKey: opts.apiKey, maxRetries }) as unknown as MessagesClient);
  const force = opts.forceToolChoice ?? !NO_FORCED_TOOL.test(opts.model);

  return {
    async structured<T>(args: { task: string; system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number }): Promise<T> {
      const tool: Anthropic.Tool = {
        name: TOOL_NAME,
        description: `Submit the final ${args.task} output. Call this tool exactly once with the complete result.`,
        input_schema: zodToJsonSchema(args.schema as unknown as z.ZodTypeAny) as Anthropic.Tool.InputSchema,
      };
      const system = `${args.system}\n\nRespond ONLY by calling the \`${TOOL_NAME}\` tool once. Do not reply with plain text.`;
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: args.prompt }];
      let lastIssues: string[] = [];

      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await client.messages.create({
          model: opts.model,
          max_tokens: args.maxTokens ?? 16000,
          system,
          tools: [tool],
          tool_choice: force ? { type: "tool", name: TOOL_NAME } : { type: "auto" },
          messages,
        });
        if (res.stop_reason === "refusal") {
          throw new LlmValidationError(`LLM refused task ${args.task}`, args.task, ["refusal"]);
        }
        const call = res.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use" && b.name === TOOL_NAME);
        if (!call) {
          lastIssues = [res.stop_reason === "max_tokens" ? "output truncated (max_tokens)" : "no tool call returned"];
          opts.log.warn({ task: args.task, attempt, stop: res.stop_reason }, "llm: no structured tool call");
          messages.push({ role: "assistant", content: res.content as unknown as Anthropic.ContentBlockParam[] });
          messages.push({ role: "user", content: `You must call the \`${TOOL_NAME}\` tool with the complete result.` });
          continue;
        }
        const parsed = args.schema.safeParse(call.input);
        if (parsed.success) return parsed.data;
        lastIssues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
        opts.log.warn({ task: args.task, attempt, issues: lastIssues }, "llm: structured output failed validation");
        messages.push({ role: "assistant", content: res.content as unknown as Anthropic.ContentBlockParam[] });
        messages.push({
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: call.id,
            is_error: true,
            content: `The input failed schema validation. Fix these problems and call \`${TOOL_NAME}\` again with the full corrected result:\n- ${lastIssues.join("\n- ")}`,
          }],
        });
      }
      throw new LlmValidationError(`LLM output for ${args.task} failed validation after retry`, args.task, lastIssues);
    },
  };
}
