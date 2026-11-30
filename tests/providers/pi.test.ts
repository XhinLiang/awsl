import { chmod, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, test } from "vitest";

import type {
  ProviderIdentity,
  ProviderRequest,
} from "../../src/core/types.js";
import {
  PI_CAPABILITIES,
  PI_FILE_RESULT_PROMPT_BYTES,
  PiAdapter,
  type PiAdapterOptions,
  buildPiArgv,
} from "../../src/providers/pi.js";

const fakePi = fileURLToPath(
  new URL("../fixtures/bin/fake-pi.mjs", import.meta.url),
);

const identity: ProviderIdentity = {
  id: "pi",
  executableRealpath: "/fixtures/pi",
  version: "1.3.0",
};

beforeAll(async () => {
  await chmod(fakePi, 0o755);
});

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    cwd: process.cwd(),
    prompt: "inspect the module",
    signal: new AbortController().signal,
    ...overrides,
  };
}

type ProcessRunner = NonNullable<PiAdapterOptions["processRunner"]>;
type ProcessOptions = Parameters<ProcessRunner>[0];

function fakeRunner(
  events: readonly unknown[],
  inspect?: (options: ProcessOptions) => void | Promise<void>,
): { calls: ProcessOptions[]; run: ProcessRunner } {
  const calls: ProcessOptions[] = [];
  return {
    calls,
    run: async (options) => {
      calls.push(options);
      await inspect?.(options);
      for (const event of events) await options.onEvent?.(event);
      return {
        eventCount: events.length,
        exitCode: 0,
        signal: null,
        stderrTail: Buffer.alloc(0),
      };
    },
  };
}

const successStream = [
  {
    type: "session",
    version: 3,
    id: "sess-pi-1",
    timestamp: "2026-11-30T00:00:00.000Z",
    cwd: "/workspace",
  },
  { type: "agent_start" },
  { type: "turn_start" },
  {
    type: "tool_execution_start",
    toolCallId: "call_bash_1",
    toolName: "bash",
    args: { command: "git status" },
  },
  {
    type: "tool_execution_end",
    toolCallId: "call_bash_1",
    toolName: "bash",
    result: { content: [{ type: "text", text: "exit status 128" }] },
    isError: true,
    durationMs: 12,
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_bash_1",
          name: "bash",
          arguments: { command: "git status" },
        },
      ],
      api: "anthropic-messages",
      provider: "ais",
      model: "claude-sonnet-5-5",
      usage: {
        input: 60,
        output: 10,
        cacheRead: 20,
        cacheWrite: 10,
        reasoning: 4,
        totalTokens: 100,
      },
      stopReason: "toolUse",
      timestamp: 1764460800000,
    },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "anthropic-messages",
      provider: "ais",
      model: "claude-sonnet-5-5",
      usage: {
        input: 40,
        output: 15,
        cacheRead: 10,
        cacheWrite: 0,
        reasoning: 6,
        totalTokens: 65,
      },
      stopReason: "stop",
      timestamp: 1764460801000,
    },
  },
  {
    type: "agent_settled",
    aborted: false,
  },
];

describe("Pi adapter contract", () => {
  test("publishes only capabilities that pi can enforce", () => {
    expect(PI_CAPABILITIES).toEqual({
      systemPrompt: "prompt-prefix",
      tools: {
        allowlist: false,
        denylist: false,
        denyAll: false,
      },
      mcp: {
        additive: false,
        strictReplacement: false,
        denyAll: false,
      },
      permissionModes: [],
      sandboxModes: [],
      skills: false,
      structuredAttemptEvents: false,
      resolvedModelEvents: false,
    });
  });

  test("builds json mode argv with model and thinking level", () => {
    expect(
      buildPiArgv({
        configuredArgs: ["--offline", "--no-mcp"],
        model: "ais/claude-sonnet-5-5",
        effort: "medium",
      }),
    ).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--offline",
      "--no-mcp",
      "--model",
      "ais/claude-sonnet-5-5",
      "--thinking",
      "medium",
    ]);
  });

  test("rejects unsafe configured args in argv builder and constructor", () => {
    expect(() => buildPiArgv({ configuredArgs: ["--mode"] })).toThrowError(
      expect.objectContaining({
        code: "CONFIG_ERROR",
        recoverable: false,
      }),
    );

    expect(
      () =>
        new PiAdapter({
          identity,
          configuredArgs: ["--model", "claude-sonnet-5-5"],
        }),
    ).toThrowError(
      expect.objectContaining({
        code: "CONFIG_ERROR",
        recoverable: false,
      }),
    );
  });

  test("consumes json events, tool trail, and cumulative token usage", async () => {
    const runner = fakeRunner(successStream);
    const adapter = new PiAdapter({
      identity,
      processRunner: runner.run,
    });

    const outcome = await adapter.run(
      request({
        effort: "medium",
        model: "ais/claude-sonnet-5-5",
      }),
    );

    expect(runner.calls[0]?.argv).toEqual([
      "--mode",
      "json",
      "--no-session",
      "--model",
      "ais/claude-sonnet-5-5",
      "--thinking",
      "medium",
    ]);
    expect(runner.calls[0]?.prompt).toBe("inspect the module");

    expect(outcome).toEqual({
      kind: "completed",
      result: {
        text: "done",
        model: "claude-sonnet-5-5",
        effort: "medium",
        toolUses: [
          {
            tool: "bash",
            input: '{"command":"git status"}',
            error: "exit status 128",
          },
        ],
      },
      usage: {
        inputTokens: 100,
        cachedInputTokens: 40,
        outputTokens: 25,
        reasoningTokens: 10,
        complete: true,
      },
      observation: {
        sessionId: "sess-pi-1",
        resolvedModel: "claude-sonnet-5-5",
      },
    });
  });

  test("marks pre-output zero-usage transient error results as recoverable with redaction", async () => {
    const adapter = new PiAdapter({
      identity,
      processRunner: async (options) => {
        await options.onEvent?.({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            api: "anthropic-messages",
            provider: "ais",
            model: "claude-sonnet-5-5",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
            },
            stopReason: "error",
            errorMessage: "HTTP 429 rate limit exceeded, token=secret-ais-key",
            timestamp: 1764460800000,
          },
        });
        await options.onEvent?.({
          type: "agent_settled",
          aborted: false,
        });
        return {
          eventCount: 2,
          exitCode: 0,
          signal: null,
          stderrTail: Buffer.alloc(0),
        };
      },
    });

    const outcome = await adapter.run(request());
    expect(outcome.kind).toBe("error");
    if (outcome.kind !== "error") throw new Error("expected error");
    expect(outcome.error.code).toBe("PROVIDER_ERROR");
    expect(outcome.error.recoverable).toBe(true);
    expect(outcome.error.message).toContain("[REDACTED]");
    expect(outcome.error.message).not.toContain("secret-ais-key");
    expect(outcome.usage).toEqual({ complete: true, outputTokens: 0 });
  });

  test("does not mark errors recoverable after substantive tool work", async () => {
    const adapter = new PiAdapter({
      identity,
      processRunner: async (options) => {
        await options.onEvent?.({
          type: "tool_execution_start",
          toolCallId: "call_1",
          toolName: "bash",
          args: { command: "ls" },
        });
        await options.onEvent?.({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            model: "claude-sonnet-5-5",
            usage: { input: 0, output: 0 },
            stopReason: "error",
            errorMessage: "503 service unavailable",
          },
        });
        await options.onEvent?.({
          type: "agent_settled",
          aborted: false,
        });
        return {
          eventCount: 3,
          exitCode: 0,
          signal: null,
          stderrTail: Buffer.alloc(0),
        };
      },
    });

    const outcome = await adapter.run(request());
    expect(outcome.kind).toBe("error");
    if (outcome.kind !== "error") throw new Error("expected error");
    expect(outcome.error.recoverable).toBe(false);
  });

  test("spills structured outputs for oversized prompts via fake-pi", async () => {
    const adapter = new PiAdapter({
      identity: {
        id: "pi",
        executableRealpath: fakePi,
        version: "1.3.0",
      },
      configuredArgs: ["--offline"],
    });

    const hugePrompt = `synthesize:${"x".repeat(PI_FILE_RESULT_PROMPT_BYTES + 2048)}`;
    const outcome = await adapter.run(
      request({
        prompt: hugePrompt,
        schema: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            length: { type: "integer" },
          },
          required: ["ok", "length"],
          additionalProperties: false,
        },
      }),
    );

    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") throw new Error("expected completion");
    expect(outcome.result.data).toEqual({
      ok: true,
      length: expect.any(Number),
    });
    expect((outcome.result.data as { length: number }).length).toBeGreaterThan(
      hugePrompt.length,
    );
  });

  test("fails closed when structured output violates the requested schema", async () => {
    const runner = fakeRunner([
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: '{"wrong":1}' }],
          model: "claude-sonnet-5-5",
          usage: { input: 5, output: 3 },
          stopReason: "stop",
        },
      },
      { type: "agent_settled", aborted: false },
    ]);
    const adapter = new PiAdapter({ identity, processRunner: runner.run });

    const outcome = await adapter.run(
      request({
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false,
        },
      }),
    );

    expect(outcome.kind).toBe("error");
    if (outcome.kind !== "error") throw new Error("expected schema error");
    expect(outcome.error.code).toBe("SCHEMA_ERROR");
  });

  test("cleans up temporary result directory even when reading result fails", async () => {
    let capturedResultPath = "";
    const adapter = new PiAdapter({
      identity,
      processRunner: async (options) => {
        const rm = /replacing its current contents: "([^"]+)"/.exec(
          options.prompt,
        );
        capturedResultPath = rm?.[1] ?? "";
        await writeFile(capturedResultPath, "", "utf8");
        await options.onEvent?.({
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: JSON.stringify({ result_path: capturedResultPath }),
              },
            ],
            model: "claude-sonnet-5-5",
            usage: { input: 1, output: 1 },
            stopReason: "stop",
          },
        });
        await options.onEvent?.({ type: "agent_settled", aborted: false });
        return {
          eventCount: 2,
          exitCode: 0,
          signal: null,
          stderrTail: Buffer.alloc(0),
        };
      },
    });

    const outcome = await adapter.run(
      request({
        prompt: "y".repeat(PI_FILE_RESULT_PROMPT_BYTES + 1024),
        schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
      }),
    );
    expect(outcome.kind).toBe("error");
    await expect(readFile(capturedResultPath, "utf8")).rejects.toThrow();
  });
});
