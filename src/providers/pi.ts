import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { TextDecoder } from "node:util";

import { COMPATIBILITY_PROFILE } from "../compat/profile.js";
import { validateProviderArgs } from "../config/model-map.js";
import { AwslError } from "../core/errors.js";
import { strictJsonClone } from "../core/strict-json.js";
import { appendToolUse, summarizeToolPayload } from "../core/tool-use.js";
import type {
  AgentEffort,
  AgentToolUse,
  NegotiatedAgentPolicy,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderIdentity,
  ProviderObservation,
  ProviderOutcome,
  ProviderRequest,
  ProviderUsage,
} from "../core/types.js";
import { snapshotAdapterOptions, snapshotProviderIdentity } from "./options.js";
import {
  type ProviderProcessResult,
  type RunProviderProcessOptions,
  runProviderProcess,
} from "./process.js";
import {
  type PreparedProviderJsonSchema,
  type PrivateJsonFile,
  createPrivateJsonFile,
  prepareProviderJsonSchema,
} from "./schema.js";

const PI_EFFORT_SET = new Set<AgentEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const PI_CAPABILITIES: ProviderCapabilities = Object.freeze({
  systemPrompt: "prompt-prefix",
  tools: Object.freeze({
    allowlist: false,
    denylist: false,
    denyAll: false,
  }),
  mcp: Object.freeze({
    additive: false,
    strictReplacement: false,
    denyAll: false,
  }),
  permissionModes: Object.freeze([]),
  sandboxModes: Object.freeze([]),
  skills: false,
  structuredAttemptEvents: false,
  resolvedModelEvents: false,
});

export interface PiArgvOptions {
  configuredArgs?: readonly string[];
  model?: string;
  effort?: AgentEffort;
}

function compatibilityError(message: string, cause?: unknown): AwslError {
  return new AwslError("COMPATIBILITY_ERROR", message, {
    provider: "pi",
    recoverable: false,
    cause,
  });
}

function providerError(
  message: string,
  cause?: unknown,
  recoverable = false,
): AwslError {
  return new AwslError("PROVIDER_ERROR", message, {
    provider: "pi",
    recoverable,
    cause,
  });
}

function assertCliValue(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.includes("\0")
  ) {
    throw compatibilityError(`${label} must be a nonempty CLI-safe string`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function buildPiArgv(options: PiArgvOptions): string[] {
  const configuredArgs = validateProviderArgs(
    "pi",
    options.configuredArgs ?? [],
  );
  const argv = ["--mode", "json", "--no-session"];
  argv.push(...configuredArgs);
  if (options.model !== undefined) {
    assertCliValue(options.model, "pi model");
    argv.push("--model", options.model);
  }
  if (options.effort !== undefined) {
    if (!PI_EFFORT_SET.has(options.effort)) {
      throw compatibilityError("pi does not support the requested effort");
    }
    argv.push("--thinking", options.effort);
  }
  return argv;
}

function snapshotAgentRecord(
  agent: NegotiatedAgentPolicy,
): Record<string, unknown> {
  try {
    const snapshot = strictJsonClone(agent, "pi agent policy");
    if (!isRecord(snapshot)) throw new TypeError();
    return snapshot;
  } catch {
    throw compatibilityError(
      "pi agent policy must contain only exact JSON data",
    );
  }
}

function validateAgentPolicy(
  request: ProviderRequest,
): NegotiatedAgentPolicy | undefined {
  if (request.model !== undefined) {
    assertCliValue(request.model, "pi model");
  }
  if (request.effort !== undefined && !PI_EFFORT_SET.has(request.effort)) {
    throw compatibilityError("pi does not support the requested effort");
  }
  if (request.schema !== undefined && !isRecord(request.schema)) {
    throw new AwslError(
      "SCHEMA_ERROR",
      "pi structured output schema must be a JSON object",
      {
        provider: "pi",
        recoverable: false,
      },
    );
  }
  if (request.agent === undefined) return undefined;
  const agent = snapshotAgentRecord(request.agent);
  const name = agent.name;
  const instructions = agent.instructions;
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\0") ||
    typeof instructions !== "string" ||
    !instructions ||
    instructions.includes("\0")
  ) {
    throw compatibilityError("pi agent policy is invalid");
  }
  const skillsPresent = Object.hasOwn(agent, "skills");
  const skills = agent.skills;
  if (skillsPresent && (!Array.isArray(skills) || skills.length !== 0)) {
    throw compatibilityError("pi cannot preserve agent skills");
  }
  if (Object.hasOwn(agent, "tools")) {
    throw compatibilityError(
      "pi cannot preserve the named-agent tool allowlist",
    );
  }
  if (Object.hasOwn(agent, "disallowedTools")) {
    throw compatibilityError(
      "pi cannot preserve the named-agent tool denylist",
    );
  }
  if (Object.hasOwn(agent, "mcp")) {
    throw compatibilityError("pi cannot preserve the named-agent MCP policy");
  }
  if (Object.hasOwn(agent, "sandboxMode")) {
    throw compatibilityError("pi cannot preserve a Codex sandbox mode");
  }
  if (Object.hasOwn(agent, "permissionMode")) {
    throw compatibilityError(
      "the pi provider protocol does not support the requested permission mode",
    );
  }
  return Object.freeze({
    instructions,
    name,
  });
}

function token(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
}

interface UsageFields {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
}

function readUsage(value: unknown): UsageFields {
  if (!isRecord(value)) return {};
  const inputTokens = token(value.input);
  const cacheRead = token(value.cacheRead);
  const cacheWrite = token(value.cacheWrite);
  const cachedInputTokens =
    cacheRead !== undefined || cacheWrite !== undefined
      ? (cacheRead ?? 0) + (cacheWrite ?? 0)
      : undefined;
  const outputTokens = token(value.output);
  const reasoningTokens = token(value.reasoning);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function addUsage(target: UsageFields, increment: UsageFields): void {
  for (const key of [
    "inputTokens",
    "cachedInputTokens",
    "outputTokens",
    "reasoningTokens",
  ] as const) {
    const value = increment[key];
    if (value !== undefined) target[key] = (target[key] ?? 0) + value;
  }
}

function makeUsage(
  authoritative: UsageFields | undefined,
  observed: UsageFields,
  terminalSeen: boolean,
): ProviderUsage {
  const source = authoritative ?? {};
  const inputTokens = source.inputTokens ?? observed.inputTokens;
  const cachedInputTokens =
    source.cachedInputTokens ?? observed.cachedInputTokens;
  const outputTokens = source.outputTokens ?? observed.outputTokens;
  const reasoningTokens = source.reasoningTokens ?? observed.reasoningTokens;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    complete: terminalSeen && authoritative?.outputTokens !== undefined,
  };
}

function hasOnlyZeroUsage(usage: ProviderUsage): boolean {
  return [
    usage.inputTokens,
    usage.cachedInputTokens,
    usage.outputTokens,
    usage.reasoningTokens,
  ].every((value) => value === undefined || value === 0);
}

const RETRYABLE_ZERO_USAGE: ProviderUsage = Object.freeze({
  complete: true,
  outputTokens: 0,
});

const ESCAPE = String.fromCharCode(0x1b);
const ANSI_ESCAPE_SEQUENCE = new RegExp(
  `${ESCAPE}(?:\\[[0-?]*[ -/]*[@-~]|\\][^\\x07]*(?:\\x07|${ESCAPE}\\\\))`,
  "g",
);

function stripControlCharacters(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? " " : character;
  }).join("");
}

function sanitizeProviderDetail(value: string): string {
  const withoutAnsi = value.replace(ANSI_ESCAPE_SEQUENCE, "");
  return stripControlCharacters(withoutAnsi)
    .replace(
      /\b(aws(?:[_-]?secret[_-]?access[_-]?key|[_-]?access[_-]?key[_-]?id|[_-]?session[_-]?token))\s*[:=]\s*[^\s,;]+/gi,
      "$1: [REDACTED]",
    )
    .replace(
      /\b(x-amz-(?:credential|security-token|signature))\s*[:=]\s*[^\s,;&]+/gi,
      "$1: [REDACTED]",
    )
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /\b(authorization)\s*[:=]\s*(?:bearer\s+)?[^\s,;]+/gi,
      "$1: [REDACTED]",
    )
    .replace(/\b(bearer)\s+[a-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(
      /\b(cookie|set-cookie|x-api-key|api[ _-]?key|token|secret|password|awsaccesskeyid)\s*[:=]\s*[^\s,;]+/gi,
      "$1: [REDACTED]",
    )
    .replace(/\b(x-amz-signature|signature)\s*=\s*[^\s,&]+/gi, "$1=[REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 2_048);
}

const TRANSIENT_PI_FAILURE =
  /(?:\b(?:408|429|500|502|503|504|529)\b|overloaded|bad gateway|gateway timeout|service unavailable|temporarily unavailable|resource_exhausted|rate limit|connection (?:closed|refused|reset)|connection reset by peer|econnreset|etimedout|network error|request timed out|upstream (?:connect|error|failure)|timeout)/i;

function isTransientPiFailure(value: string): boolean {
  return TRANSIENT_PI_FAILURE.test(value);
}

interface PiAssistantSnapshot {
  stopReason: string;
  text: string;
  errorMessage?: string;
}

interface PiSuccessTerminal {
  kind: "success";
  text: string;
  usage: UsageFields;
}

interface PiErrorTerminal {
  kind: "error";
  detail: string;
  usage: UsageFields;
}

type PiTerminal = PiSuccessTerminal | PiErrorTerminal;

function extractToolResultText(result: unknown): unknown {
  if (!isRecord(result)) return result;
  if (Array.isArray(result.content)) {
    const texts = result.content
      .filter(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) &&
          entry.type === "text" &&
          typeof entry.text === "string",
      )
      .map((entry) => entry.text as string);
    if (texts.length > 0) return texts.join("\n");
  }
  return result;
}

class PiProtocol {
  #sessionSeen = false;
  #sessionId?: string;
  #resolvedModel?: string;
  #hasSubstantiveWork = false;
  #observedUsage: UsageFields = {};
  #lastAssistant?: PiAssistantSnapshot;
  #terminal?: PiTerminal;
  #toolUses: AgentToolUse[] = [];
  #toolUseIndexById = new Map<string, number>();

  get hasTerminalError(): boolean {
    return this.#terminal?.kind === "error";
  }

  get observation(): ProviderObservation | undefined {
    if (this.#sessionId === undefined && this.#resolvedModel === undefined) {
      return undefined;
    }
    return {
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
      ...(this.#resolvedModel === undefined
        ? {}
        : { resolvedModel: this.#resolvedModel }),
    };
  }

  get usage(): ProviderUsage {
    return makeUsage(
      this.#terminal?.usage,
      this.#observedUsage,
      this.#terminal !== undefined,
    );
  }

  retryableTransportFailure(cause: unknown, failureStderr?: string): boolean {
    if (this.#hasSubstantiveWork || !hasOnlyZeroUsage(this.usage)) return false;
    const detail =
      (this.#terminal?.kind === "error" ? this.#terminal.detail : undefined) ??
      (failureStderr === undefined
        ? undefined
        : sanitizeProviderDetail(failureStderr)) ??
      (cause instanceof Error
        ? sanitizeProviderDetail(cause.message)
        : undefined);
    return detail !== undefined && isTransientPiFailure(detail);
  }

  #observeSessionId(value: unknown): void {
    if (typeof value !== "string" || value.length === 0) {
      throw providerError("pi protocol error: session id must be nonempty");
    }
    if (this.#sessionId !== undefined && this.#sessionId !== value) {
      throw providerError(
        "pi protocol error: conflicting session id observations",
      );
    }
    this.#sessionId = value;
  }

  #observeModel(value: unknown): void {
    if (value === undefined) return;
    if (typeof value !== "string" || value.length === 0) {
      throw providerError(
        "pi protocol error: resolved model must be a nonempty string",
      );
    }
    if (this.#resolvedModel !== undefined && this.#resolvedModel !== value) {
      throw providerError(
        "pi protocol error: conflicting resolved model observations",
      );
    }
    this.#resolvedModel = value;
  }

  #recordToolCall(id: string, name: string, args: unknown): void {
    if (this.#toolUseIndexById.has(id)) return;
    const before = this.#toolUses.length;
    const use: AgentToolUse = { tool: name };
    if (args !== undefined) {
      use.input = summarizeToolPayload(args);
    }
    appendToolUse(this.#toolUses, use);
    if (this.#toolUses.length > before) {
      this.#toolUseIndexById.set(id, before);
    }
  }

  #recordToolEnd(id: string, isError: boolean, result: unknown): void {
    if (!isError) return;
    const index = this.#toolUseIndexById.get(id);
    const use = index === undefined ? undefined : this.#toolUses[index];
    if (use !== undefined && use.error === undefined) {
      use.error = summarizeToolPayload(extractToolResultText(result));
    }
  }

  consume(value: unknown): void {
    if (this.#terminal !== undefined) {
      throw providerError("pi emitted an event after agent_settled");
    }
    if (!isRecord(value) || typeof value.type !== "string") {
      throw providerError("pi emitted an invalid event envelope");
    }

    switch (value.type) {
      case "session": {
        if (this.#sessionSeen) {
          throw providerError("pi emitted duplicate session headers");
        }
        this.#sessionSeen = true;
        this.#observeSessionId(value.id);
        break;
      }
      case "tool_execution_start": {
        if (
          typeof value.toolCallId !== "string" ||
          value.toolCallId.length === 0 ||
          typeof value.toolName !== "string" ||
          value.toolName.length === 0
        ) {
          throw providerError("pi emitted an invalid tool_execution_start");
        }
        this.#hasSubstantiveWork = true;
        this.#recordToolCall(value.toolCallId, value.toolName, value.args);
        break;
      }
      case "tool_execution_end": {
        if (
          typeof value.toolCallId !== "string" ||
          value.toolCallId.length === 0 ||
          typeof value.toolName !== "string" ||
          value.toolName.length === 0 ||
          typeof value.isError !== "boolean"
        ) {
          throw providerError("pi emitted an invalid tool_execution_end");
        }
        this.#hasSubstantiveWork = true;
        this.#recordToolCall(value.toolCallId, value.toolName, undefined);
        this.#recordToolEnd(value.toolCallId, value.isError, value.result);
        break;
      }
      case "message_end": {
        if (
          !isRecord(value.message) ||
          typeof value.message.role !== "string"
        ) {
          throw providerError("pi emitted an invalid message_end event");
        }
        const message = value.message;
        if (message.role === "assistant") {
          if (
            !Array.isArray(message.content) ||
            typeof message.stopReason !== "string"
          ) {
            throw providerError("pi emitted an invalid assistant message");
          }
          this.#observeModel(message.model);
          addUsage(this.#observedUsage, readUsage(message.usage));
          const textBlocks: string[] = [];
          for (const block of message.content) {
            if (!isRecord(block)) continue;
            if (block.type === "text" && typeof block.text === "string") {
              if (block.text.length > 0) this.#hasSubstantiveWork = true;
              textBlocks.push(block.text);
            } else if (
              block.type === "toolCall" &&
              typeof block.id === "string" &&
              block.id.length > 0 &&
              typeof block.name === "string" &&
              block.name.length > 0
            ) {
              this.#hasSubstantiveWork = true;
              this.#recordToolCall(block.id, block.name, block.arguments);
            }
          }
          this.#lastAssistant = {
            stopReason: message.stopReason,
            text: textBlocks.join("\n"),
            ...(typeof message.errorMessage === "string" &&
            message.errorMessage.trim().length > 0
              ? { errorMessage: message.errorMessage }
              : {}),
          };
        } else if (message.role === "toolResult") {
          if (
            typeof message.toolCallId === "string" &&
            message.toolCallId.length > 0 &&
            typeof message.isError === "boolean"
          ) {
            this.#recordToolEnd(message.toolCallId, message.isError, message);
          }
        }
        break;
      }
      case "agent_settled": {
        if (typeof value.aborted !== "boolean") {
          throw providerError("pi emitted an invalid agent_settled event");
        }
        const usageSnapshot: UsageFields = { ...this.#observedUsage };
        if (value.aborted) {
          this.#terminal = {
            kind: "error",
            detail: "aborted",
            usage: usageSnapshot,
          };
          break;
        }
        if (this.#lastAssistant === undefined) {
          this.#terminal = {
            kind: "error",
            detail: "missing assistant response",
            usage: usageSnapshot,
          };
          break;
        }
        if (this.#lastAssistant.stopReason !== "stop") {
          const detail =
            this.#lastAssistant.errorMessage !== undefined
              ? sanitizeProviderDetail(this.#lastAssistant.errorMessage)
              : `stopReason ${sanitizeProviderDetail(this.#lastAssistant.stopReason)}`;
          this.#terminal = {
            kind: "error",
            detail,
            usage: usageSnapshot,
          };
          break;
        }
        if (usageSnapshot.outputTokens === undefined) {
          usageSnapshot.outputTokens = 0;
        }
        this.#terminal = {
          kind: "success",
          text: this.#lastAssistant.text,
          usage: usageSnapshot,
        };
        break;
      }
      default:
        // Forward-compatibility: ignore streaming deltas and informational events.
        break;
    }
  }

  finish(
    request: ProviderRequest,
    schema: PreparedProviderJsonSchema | undefined,
    fileResult?: { packet: string; path: string },
  ): ProviderOutcome {
    const observation = this.observation;
    const usage = this.usage;

    if (this.#terminal === undefined) {
      return {
        kind: "error",
        error: providerError("pi exited without agent_settled"),
        usage,
        ...(observation === undefined ? {} : { observation }),
      };
    }

    if (this.#terminal.kind === "error") {
      const recoverable =
        !this.#hasSubstantiveWork &&
        hasOnlyZeroUsage(usage) &&
        isTransientPiFailure(this.#terminal.detail);
      return {
        kind: "error",
        error: providerError(
          `pi turn failed: ${this.#terminal.detail}`,
          undefined,
          recoverable,
        ),
        usage: recoverable ? RETRYABLE_ZERO_USAGE : usage,
        ...(observation === undefined ? {} : { observation }),
      };
    }

    let completedText = this.#terminal.text;
    let structuredCandidate: unknown;

    if (fileResult !== undefined) {
      try {
        const reference = JSON.parse(completedText) as unknown;
        if (
          !isRecord(reference) ||
          Object.keys(reference).length !== 1 ||
          reference.result_path !== fileResult.path
        ) {
          throw new TypeError("invalid result file reference");
        }
        completedText = fileResult.packet;
        structuredCandidate = JSON.parse(fileResult.packet) as unknown;
      } catch (error) {
        return {
          kind: "error",
          error: new AwslError(
            "SCHEMA_ERROR",
            "pi returned an invalid structured result file reference",
            {
              provider: "pi",
              recoverable: false,
              cause: error,
            },
          ),
          usage,
          ...(observation === undefined ? {} : { observation }),
        };
      }
    }

    const resolvedModel = this.#resolvedModel ?? request.model;
    const baseResult = {
      text: completedText,
      ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
      ...(request.effort === undefined ? {} : { effort: request.effort }),
      ...(this.#toolUses.length === 0 ? {} : { toolUses: [...this.#toolUses] }),
    };

    if (request.schema !== undefined) {
      try {
        const data =
          structuredCandidate !== undefined
            ? structuredCandidate
            : (JSON.parse(completedText) as unknown);
        if (schema === undefined || !schema.matches(data)) {
          return {
            kind: "error",
            error: new AwslError(
              "SCHEMA_ERROR",
              "pi structured result does not match the requested schema",
              {
                provider: "pi",
                recoverable: false,
              },
            ),
            usage,
            ...(observation === undefined ? {} : { observation }),
          };
        }
        return {
          kind: "completed",
          result: {
            ...baseResult,
            data,
          },
          usage,
          ...(observation === undefined ? {} : { observation }),
        };
      } catch (error) {
        return {
          kind: "error",
          error: new AwslError(
            "SCHEMA_ERROR",
            "pi returned invalid structured JSON",
            {
              provider: "pi",
              recoverable: false,
              cause: error,
            },
          ),
          usage,
          ...(observation === undefined ? {} : { observation }),
        };
      }
    }

    return {
      kind: "completed",
      result: baseResult,
      usage,
      ...(observation === undefined ? {} : { observation }),
    };
  }
}

function escapedAgentName(name: string): string {
  return name
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export const PI_FILE_RESULT_PROMPT_BYTES = 128 * 1024;

function structuredOutputContract(schemaPacket?: string): string {
  const lines = [
    "<awsl-structured-output>",
    "Complete the requested task before emitting the final JSON value.",
    "Populate every collection from the actual task result. Return an empty collection only after verifying that no matching items exist.",
    "Do not truncate, summarize, or replace a large result with an empty collection. Use the available tools to derive the exact values when the task requests them.",
  ];
  if (schemaPacket !== undefined) {
    lines.push(
      `Your final response must be ONLY a raw UTF-8 JSON value matching this JSON Schema, with no markdown code fences and no surrounding prose: ${schemaPacket}`,
    );
  }
  lines.push("</awsl-structured-output>");
  return lines.join("\n");
}

function fileResultContract(path: string, schemaPacket: string): string {
  return [
    "<awsl-file-result>",
    "The complete structured result may be too large for a single inline response.",
    `Write the exact UTF-8 JSON result to this file, replacing its current contents: ${JSON.stringify(path)}`,
    `The file contents must match this JSON Schema: ${schemaPacket}`,
    `After the file is written and verified, emit only this final raw JSON reference (with no markdown code fences and no surrounding prose): ${JSON.stringify({ result_path: path })}`,
    "Do not embed the full result itself in the final response.",
    "</awsl-file-result>",
  ].join("\n");
}

function providerPrompt(
  request: ProviderRequest,
  agent: NegotiatedAgentPolicy | undefined,
  schemaPacket: string | undefined,
  fileResult?: { path: string; schemaPacket: string },
): string {
  const sections: string[] = [];
  if (agent !== undefined) {
    sections.push(
      [
        `<awsl-agent name="${escapedAgentName(agent.name)}">`,
        agent.instructions,
        "</awsl-agent>",
      ].join("\n"),
    );
  }
  if (request.schema !== undefined) {
    sections.push(
      structuredOutputContract(
        fileResult === undefined ? schemaPacket : undefined,
      ),
    );
  }
  if (fileResult !== undefined) {
    sections.push(fileResultContract(fileResult.path, fileResult.schemaPacket));
  }
  sections.push(request.prompt);
  return sections.join("\n\n");
}

async function readStructuredResultFile(path: string): Promise<string> {
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > COMPATIBILITY_PROFILE.providerProcess.maxNdjsonLineBytes
    ) {
      throw new TypeError("structured result file has an invalid size");
    }
    const bytes = await handle.readFile();
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    await handle.close();
  }
}

function cancelled(reason?: unknown): AwslError {
  return reason instanceof AwslError && reason.code === "CANCELLED"
    ? reason
    : new AwslError("CANCELLED", "pi provider call cancelled", {
        provider: "pi",
        recoverable: false,
        cause: reason,
      });
}

export type PiProcessRunner = (
  options: RunProviderProcessOptions,
) => Promise<ProviderProcessResult>;

export interface PiAdapterOptions {
  identity: ProviderIdentity;
  configuredArgs?: readonly string[];
  processRunner?: PiProcessRunner;
}

export class PiAdapter implements ProviderAdapter {
  readonly id = "pi" as const;
  readonly capabilities = PI_CAPABILITIES;
  readonly identity: ProviderIdentity;
  readonly #configuredArgs: readonly string[];
  readonly #processRunner: PiProcessRunner;

  constructor(options: PiAdapterOptions) {
    const snapshot = snapshotAdapterOptions(options, "pi", [
      "identity",
      "configuredArgs",
      "processRunner",
    ]);
    this.identity = snapshotProviderIdentity(snapshot.identity, "pi");
    this.#configuredArgs = validateProviderArgs(
      "pi",
      (snapshot.configuredArgs ?? []) as readonly string[],
    );
    if (
      Object.hasOwn(snapshot, "processRunner") &&
      typeof snapshot.processRunner !== "function"
    ) {
      throw new AwslError(
        "CONFIG_ERROR",
        "pi process runner must be an own data function",
        { recoverable: false },
      );
    }
    this.#processRunner =
      (snapshot.processRunner as PiProcessRunner | undefined) ??
      runProviderProcess;
  }

  async run(request: ProviderRequest): Promise<ProviderOutcome> {
    if (request.signal.aborted) throw cancelled(request.signal.reason);
    const agent = validateAgentPolicy(request);

    const protocol = new PiProtocol();
    let protocolFailure: AwslError | undefined;
    let failureStderr: string | undefined;
    let schema: PreparedProviderJsonSchema | undefined;
    let resultArtifact: PrivateJsonFile | undefined;

    const sizingPrompt = providerPrompt(request, agent, undefined);

    try {
      if (request.schema !== undefined) {
        schema = prepareProviderJsonSchema(request.schema, {
          label: "pi structured output schema",
          provider: "pi",
        });
        if (
          Buffer.byteLength(sizingPrompt, "utf8") >= PI_FILE_RESULT_PROMPT_BYTES
        ) {
          try {
            resultArtifact = await createPrivateJsonFile("null", {
              basename: "result.json",
              prefix: "awsl-pi-result-",
            });
          } catch (error) {
            if (error instanceof AwslError) throw error;
            throw new AwslError(
              "SCHEMA_ERROR",
              "Could not create the pi result artifact",
              {
                provider: "pi",
                recoverable: false,
                cause: error,
              },
            );
          }
        }
      }

      const fileResultSpec =
        resultArtifact === undefined || schema === undefined
          ? undefined
          : { path: resultArtifact.path, schemaPacket: schema.packet };
      const fullPrompt = providerPrompt(
        request,
        agent,
        schema?.packet,
        fileResultSpec,
      );

      await this.#processRunner({
        executable: this.identity.executableRealpath,
        argv: buildPiArgv({
          configuredArgs: this.#configuredArgs,
          model: request.model,
          effort: request.effort,
        }),
        cwd: request.cwd,
        prompt: fullPrompt,
        signal: request.signal,
        onFailureStderr: (stderrTail) => {
          failureStderr = stderrTail.toString("utf8");
        },
        onEvent: async (event) => {
          try {
            protocol.consume(event);
          } catch (error) {
            protocolFailure =
              error instanceof AwslError
                ? error
                : providerError("pi protocol validation failed", error);
            throw protocolFailure;
          }
          await request.onRawEvent?.(event);
        },
      });

      const fileResult =
        resultArtifact === undefined
          ? undefined
          : {
              packet: await readStructuredResultFile(resultArtifact.path),
              path: resultArtifact.path,
            };
      return protocol.finish(request, schema, fileResult);
    } catch (error) {
      if (error instanceof AwslError && error.code === "CANCELLED") throw error;
      if (
        protocolFailure === undefined &&
        !(error instanceof AwslError && error.code === "PERSISTENCE_ERROR") &&
        protocol.hasTerminalError
      ) {
        return protocol.finish(request, schema);
      }
      const recoverable =
        protocolFailure === undefined &&
        protocol.retryableTransportFailure(error, failureStderr);
      return {
        kind: "error",
        error:
          (error instanceof AwslError && error.code === "PERSISTENCE_ERROR"
            ? error
            : protocolFailure) ??
          providerError("pi process transport failed", error, recoverable),
        usage: recoverable ? RETRYABLE_ZERO_USAGE : protocol.usage,
        ...(protocol.observation === undefined
          ? {}
          : { observation: protocol.observation }),
      };
    } finally {
      await resultArtifact?.dispose();
    }
  }
}
