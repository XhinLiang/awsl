import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, test } from "vitest";

import { executeCli } from "../../src/cli/commands.js";
import { createOutputController } from "../../src/cli/output.js";
import { createEvent } from "../../src/core/events.js";

const workflows = dirname(
  fileURLToPath(new URL("../fixtures/workflows/args.js", import.meta.url)),
);
const fakeCodex = fileURLToPath(
  new URL("../fixtures/bin/fake-codex.mjs", import.meta.url),
);
const fakeClaude = fileURLToPath(
  new URL("../fixtures/bin/fake-claude.mjs", import.meta.url),
);
const fakeAgy = fileURLToPath(
  new URL("../fixtures/bin/fake-agy.mjs", import.meta.url),
);
const fakePi = fileURLToPath(
  new URL("../fixtures/bin/fake-pi.mjs", import.meta.url),
);

beforeAll(async () => {
  await Promise.all([
    chmod(fakeCodex, 0o755),
    chmod(fakeClaude, 0o755),
    chmod(fakeAgy, 0o755),
    chmod(fakePi, 0o755),
  ]);
});

function output(format: "pretty" | "json" | "jsonl") {
  let stdout = "";
  let stderr = "";
  return {
    controller: createOutputController({
      format,
      stdoutIsTTY: false,
      writeStdout: (value) => {
        stdout += value;
      },
      writeStderr: (value) => {
        stderr += value;
      },
    }),
    read: () => ({ stdout, stderr }),
  };
}

function cliContext(
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { stdin?: string; stdinIsTTY?: boolean } = {},
) {
  let stdout = "";
  let stderr = "";
  return {
    context: {
      cwd,
      env,
      homeDir: join(cwd, "home"),
      stdoutIsTTY: false,
      stdin: {
        isTTY: options.stdinIsTTY ?? true,
        read: async () => options.stdin ?? "",
      },
      writeStdout: async (value: string) => {
        stdout += value;
      },
      writeStderr: async (value: string) => {
        stderr += value;
      },
    },
    output: () => ({ stdout, stderr }),
  };
}

describe("CLI output modes", () => {
  test("JSON emits one final envelope and no progress records", async () => {
    const value = output("json");
    await value.controller.event(
      createEvent("run.started", "wf_test", { attemptSeq: 0 }),
    );
    await value.controller.complete({
      runId: "wf_test",
      status: "completed",
      result: { value: 7 },
    });

    expect(value.read().stderr).toBe("");
    expect(JSON.parse(value.read().stdout)).toEqual({
      runId: "wf_test",
      status: "completed",
      result: { value: 7 },
    });
    expect(value.read().stdout.endsWith("\n")).toBe(true);
  });

  test("JSONL emits only versioned events", async () => {
    const value = output("jsonl");
    const event = createEvent("run.started", "wf_test", { attemptSeq: 0 });
    await value.controller.event(event);
    await value.controller.complete({
      runId: "wf_test",
      status: "completed",
      result: { value: 7 },
    });

    expect(value.read().stderr).toBe("");
    expect(
      value
        .read()
        .stdout.trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([event]);
  });

  test("pretty writes progress to stderr and the business result to stdout", async () => {
    const value = output("pretty");
    await value.controller.event(
      createEvent("workflow.log", "wf_test", {
        level: "info",
        message: "collecting",
      }),
    );
    await value.controller.complete({
      runId: "wf_test",
      status: "completed",
      result: { value: 7 },
    });

    expect(value.read().stderr).toContain("collecting");
    expect(JSON.parse(value.read().stdout)).toEqual({ value: 7 });
  });

  test("defensively redacts event output while preserving business results", async () => {
    const secret = "CLI_EVENT_SECRET";
    const value = output("jsonl");
    await value.controller.event(
      createEvent("workflow.log", "wf_test", {
        message: `Authorization: Bearer ${secret}`,
      }),
    );
    await value.controller.complete({
      runId: "wf_test",
      status: "completed",
      result: { token: secret },
    });

    expect(value.read().stdout).not.toContain(secret);
    expect(value.read().stdout).toContain("[REDACTED]");

    const business = output("json");
    await business.controller.complete({
      runId: "wf_test",
      status: "completed",
      result: { token: secret },
    });
    expect(JSON.parse(business.read().stdout).result).toEqual({
      token: secret,
    });
  });

  test("auto resolves from stdout TTY state", () => {
    expect(
      createOutputController({
        format: "auto",
        stdoutIsTTY: true,
        writeStdout: () => {},
        writeStderr: () => {},
      }).format,
    ).toBe("pretty");
    expect(
      createOutputController({
        format: "auto",
        stdoutIsTTY: false,
        writeStdout: () => {},
        writeStderr: () => {},
      }).format,
    ).toBe("jsonl");
  });
});

describe("CLI workflow execution", () => {
  test("passes a run-scoped sandbox and rejects permission drift on resume", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-sandbox-")));
    const capture = join(cwd, "capture.jsonl");
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_CODEX_COMMAND: fakeCodex,
      AWSL_FAKE_CODEX_CAPTURE: capture,
      CODEX_HOME: join(cwd, "codex-home"),
    };
    const cli = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          "run",
          join(workflows, "nested", "basic-agent.js"),
          "--provider",
          "codex",
          "--codex-sandbox",
          "danger-full-access",
          "--args",
          '{"prompt":"hello"}',
          "--format",
          "json",
        ],
        cli.context,
      ),
    ).toBe(0);
    const invocation = JSON.parse((await readFile(capture, "utf8")).trim());
    expect(invocation.argv).toContain("--sandbox");
    expect(invocation.argv).toContain("danger-full-access");
    const runId = JSON.parse(cli.output().stdout).runId;
    const resume = cliContext(cwd, env);
    expect(
      await executeCli(
        ["resume", runId, "--codex-sandbox", "read-only", "--format", "json"],
        resume.context,
      ),
    ).not.toBe(0);
    expect((await readFile(capture, "utf8")).trim().split("\n")).toHaveLength(
      1,
    );
    const same = cliContext(cwd, env);
    const code = await executeCli(
      [
        "resume",
        runId,
        "--codex-sandbox",
        "danger-full-access",
        "--format",
        "json",
      ],
      same.context,
    );
    expect(code, same.output().stderr).toBe(0);
  });

  test("supports the leading workflow form with JSON args and durable JSON output", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-cli-run-")));
    const log = join(cwd, "codex.log");
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_CODEX_COMMAND: fakeCodex,
      AWSL_FAKE_CODEX_LOG: log,
      CODEX_HOME: join(cwd, "codex-home"),
    };
    const cli = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          join(workflows, "args.js"),
          "--args",
          '{"value":7}',
          "--format",
          "json",
        ],
        cli.context,
      ),
    ).toBe(0);
    expect(JSON.parse(cli.output().stdout)).toMatchObject({
      runId: expect.stringMatching(/^wf-/),
      status: "completed",
      result: { value: 7 },
      timing: {
        version: 1,
        status: "completed",
        elapsedMs: expect.any(Number),
        activeMs: expect.any(Number),
        idleMs: expect.any(Number),
        attempts: [expect.objectContaining({ attemptSeq: 0 })],
      },
    });
    expect(cli.output().stderr).toBe("");
    expect(await readFile(log, "utf8")).toBe("version\n");
  });

  test("runs a real Codex JSONL protocol fixture and includes result in completion", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-cli-run-")));
    const log = join(cwd, "codex.log");
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_CODEX_COMMAND: fakeCodex,
      AWSL_FAKE_CODEX_LOG: log,
      CODEX_HOME: join(cwd, "codex-home"),
    };
    const cli = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          "run",
          join(workflows, "nested", "basic-agent.js"),
          "--args",
          '{"prompt":"hello"}',
          "--format",
          "jsonl",
        ],
        cli.context,
      ),
    ).toBe(0);
    const events = cli
      .output()
      .stdout.trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.every((event) => event.version === 1)).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: "run.completed",
      data: {
        status: "completed",
        result: { answer: "FAKE", requestedStatus: "failed" },
      },
    });
    expect(await readFile(log, "utf8")).toBe("version\nrun\n");
  });

  test("completes and resumes a Codex call with a durable tool-use trail", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-tool-use-")));
    const log = join(cwd, "codex.log");
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_CODEX_COMMAND: fakeCodex,
      AWSL_FAKE_CODEX_LOG: log,
      AWSL_FAKE_CODEX_TOOL_USE: "1",
      CODEX_HOME: join(cwd, "codex-home"),
    };
    const first = cliContext(cwd, env);
    const workflow = join(workflows, "nested", "basic-agent.js");
    const code = await executeCli(
      ["run", workflow, "--args", '{"prompt":"hello"}', "--format", "json"],
      first.context,
    );
    expect(code, first.output().stderr).toBe(0);
    const runId = JSON.parse(first.output().stdout).runId as string;
    const projects = await readdir(join(cwd, "state", "projects"));
    expect(projects).toHaveLength(1);
    const journal = (
      await readFile(
        join(
          cwd,
          "state",
          "projects",
          projects[0],
          "runs",
          runId,
          "journal.jsonl",
        ),
        "utf8",
      )
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(journal).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: "completed",
          completed: expect.objectContaining({
            result: expect.objectContaining({
              toolUses: [
                {
                  tool: "file_change",
                  input: '[{"path":"proof.txt","kind":"add"}]',
                },
              ],
            }),
          }),
        }),
      ]),
    );

    const resumed = cliContext(cwd, env);
    expect(
      await executeCli(["resume", runId, "--format", "json"], resumed.context),
      resumed.output().stderr,
    ).toBe(0);
    expect(JSON.parse(resumed.output().stdout).status).toBe("completed");
    expect(
      (await readFile(log, "utf8"))
        .split("\n")
        .filter((line) => line === "run"),
    ).toHaveLength(1);
  });

  test("passes the CLI context environment to the Claude provider process", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-cli-run-")));
    const capture = join(cwd, "claude-capture.jsonl");
    const ambientCapture = process.env.AWSL_FAKE_CLAUDE_CAPTURE;
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_CLAUDE_COMMAND: fakeClaude,
      AWSL_FAKE_CLAUDE_CAPTURE: capture,
      CLAUDE_CONFIG_DIR: join(cwd, "claude-config"),
    };
    const cli = cliContext(cwd, env);

    expect(
      await executeCli(
        [
          "run",
          join(workflows, "nested", "basic-agent.js"),
          "--provider",
          "claude",
          "--args",
          '{"prompt":"fixture:success"}',
          "--format",
          "jsonl",
        ],
        cli.context,
      ),
    ).toBe(0);

    const events = cli
      .output()
      .stdout.trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({
      type: "run.completed",
      data: {
        status: "completed",
        result: {
          answer: "ok",
          requestedStatus: "failed",
        },
      },
    });
    const invocation = JSON.parse((await readFile(capture, "utf8")).trim());
    expect(invocation.prompt).toBe("fixture:success");
    expect(invocation.argv).toEqual(
      expect.arrayContaining([
        "-p",
        "--verbose",
        "--output-format",
        "stream-json",
      ]),
    );
    expect(process.env.AWSL_FAKE_CLAUDE_CAPTURE).toBe(ambientCapture);
  });

  test("routes a named Codex agent to its native TOML policy on Codex CLI 0.146.0", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-cli-run-")));
    const codexHome = join(cwd, "codex-home");
    const claudeConfigDir = join(cwd, "claude-config");
    const workflow = join(cwd, "named-agent.js");
    const log = join(cwd, "codex.log");
    const capture = join(cwd, "codex-capture.jsonl");
    await Promise.all([
      mkdir(join(codexHome, "agents"), { recursive: true }),
      mkdir(join(claudeConfigDir, "agents"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(
        join(codexHome, "agents", "audit-worker.toml"),
        [
          'name = "audit-worker"',
          'description = "Native audit worker"',
          'developer_instructions = "CODEX_NATIVE_AUDIT_MARKER"',
          'model = "gpt-5.5"',
          'model_reasoning_effort = "xhigh"',
          'sandbox_mode = "read-only"',
          "",
        ].join("\n"),
      ),
      writeFile(
        join(claudeConfigDir, "agents", "audit-worker.md"),
        [
          "---",
          "name: audit-worker",
          "description: Foreign audit worker",
          "model: claude-opus-foreign",
          "---",
          "CLAUDE_FOREIGN_AUDIT_MARKER",
          "",
        ].join("\n"),
      ),
      writeFile(
        workflow,
        [
          "export const meta = {",
          '  name: "named-codex-agent",',
          '  description: "Run one named agent",',
          "}",
          "",
          'return await agent("native agent prompt", { agentType: "audit-worker" })',
          "",
        ].join("\n"),
      ),
    ]);
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_CODEX_COMMAND: fakeCodex,
      AWSL_FAKE_CODEX_LOG: log,
      AWSL_FAKE_CODEX_CAPTURE: capture,
      AWSL_FAKE_CODEX_VERSION: "0.146.0",
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
    };
    const cli = cliContext(cwd, env);
    const ambientVersion = process.env.AWSL_FAKE_CODEX_VERSION;
    expect(
      await executeCli(
        ["run", workflow, "--provider", "codex", "--format", "jsonl"],
        cli.context,
      ),
    ).toBe(0);

    const events = cli
      .output()
      .stdout.trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({
      type: "run.completed",
      data: { status: "completed", result: "FAKE" },
    });
    const invocation = JSON.parse((await readFile(capture, "utf8")).trim());
    expect(invocation.argv).toEqual([
      "-m",
      "gpt-5.5",
      "-c",
      'model_reasoning_effort="xhigh"',
      "--sandbox",
      "read-only",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-",
    ]);
    expect(invocation.prompt).toContain("CODEX_NATIVE_AUDIT_MARKER");
    expect(invocation.prompt).not.toContain("CLAUDE_FOREIGN_AUDIT_MARKER");
    expect(invocation.argv).not.toContain("claude-opus-foreign");
    expect(await readFile(log, "utf8")).toBe("version\nrun\n");
    expect(process.env.AWSL_FAKE_CODEX_VERSION).toBe(ambientVersion);
  });

  test("runs and resumes with the agy provider and pins --agy-permission-mode", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-agy-cli-")));
    const capture = join(cwd, "agy-capture.jsonl");
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_AGY_COMMAND: fakeAgy,
      AWSL_FAKE_AGY_CAPTURE: capture,
      AGY_CONFIG_DIR: join(cwd, "agy-home"),
    };

    const doctor = cliContext(cwd, { ...env, AWSL_PROVIDER: "agy" });
    expect(
      await executeCli(["doctor", "--format", "json"], doctor.context),
    ).toBe(0);
    expect(JSON.parse(doctor.output().stdout)).toMatchObject({
      status: "ok",
      selectedProvider: "agy",
      checks: {
        agy: {
          available: true,
          version: "1.5.16",
          support: "verified",
        },
      },
    });

    const cli = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          "run",
          join(workflows, "nested", "basic-agent.js"),
          "--provider",
          "agy",
          "--agy-permission-mode",
          "bypassPermissions",
          "--args",
          '{"prompt":"hello-agy"}',
          "--format",
          "json",
        ],
        cli.context,
      ),
    ).toBe(0);

    const parsedRun = JSON.parse(cli.output().stdout);
    expect(parsedRun.status).toBe("completed");
    expect(parsedRun.result).toMatchObject({
      answer: expect.stringContaining("hello-agy"),
    });
    const invocation = JSON.parse((await readFile(capture, "utf8")).trim());
    expect(invocation.argv).toContain("--dangerously-skip-permissions");

    const drift = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          "resume",
          parsedRun.runId,
          "--agy-permission-mode",
          "auto",
          "--format",
          "json",
        ],
        drift.context,
      ),
    ).not.toBe(0);

    const matchingResume = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          "resume",
          parsedRun.runId,
          "--agy-permission-mode",
          "bypassPermissions",
          "--format",
          "json",
        ],
        matchingResume.context,
      ),
    ).toBe(0);
  });

  test("runs and resumes with the pi provider and pins native settings", async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "awsl-pi-cli-")));
    const piHome = join(cwd, "pi-agent");
    await mkdir(piHome, { recursive: true });
    await writeFile(
      join(piHome, "settings.json"),
      JSON.stringify({
        defaultProvider: "ais",
        defaultModel: "claude-sonnet-5-5",
        defaultThinkingLevel: "medium",
      }),
      "utf8",
    );
    const capture = join(cwd, "pi-capture.jsonl");
    const env = {
      ...process.env,
      AWSL_STATE_DIR: join(cwd, "state"),
      AWSL_PI_COMMAND: fakePi,
      AWSL_FAKE_PI_CAPTURE: capture,
      PI_CODING_AGENT_DIR: piHome,
    };

    const doctor = cliContext(cwd, { ...env, AWSL_PROVIDER: "pi" });
    expect(
      await executeCli(["doctor", "--format", "json"], doctor.context),
    ).toBe(0);
    expect(JSON.parse(doctor.output().stdout)).toMatchObject({
      status: "ok",
      selectedProvider: "pi",
      checks: {
        pi: {
          available: true,
          version: "1.3.0",
          support: "verified",
        },
      },
    });

    const cli = cliContext(cwd, env);
    expect(
      await executeCli(
        [
          "run",
          join(workflows, "nested", "basic-agent.js"),
          "--provider",
          "pi",
          "--args",
          '{"prompt":"hello-pi"}',
          "--format",
          "json",
        ],
        cli.context,
      ),
    ).toBe(0);

    const parsedRun = JSON.parse(cli.output().stdout);
    expect(parsedRun.status).toBe("completed");
    expect(parsedRun.result).toMatchObject({
      answer: expect.stringContaining("hello-pi"),
    });
    const invocation = JSON.parse((await readFile(capture, "utf8")).trim());
    expect(invocation.argv).toEqual(["--mode", "json", "--no-session"]);

    const matchingResume = cliContext(cwd, env);
    expect(
      await executeCli(
        ["resume", parsedRun.runId, "--format", "json"],
        matchingResume.context,
      ),
    ).toBe(0);

    await writeFile(
      join(piHome, "settings.json"),
      JSON.stringify({
        defaultProvider: "ais",
        defaultModel: "claude-opus-5-5",
        defaultThinkingLevel: "high",
      }),
      "utf8",
    );
    const driftedResume = cliContext(cwd, env);
    expect(
      await executeCli(
        ["resume", parsedRun.runId, "--format", "json"],
        driftedResume.context,
      ),
    ).not.toBe(0);
  });
});
