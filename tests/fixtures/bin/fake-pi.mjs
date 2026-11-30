#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const argv = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-v")) {
  process.stdout.write(`${process.env.AWSL_FAKE_PI_VERSION || "1.3.0"}\n`);
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
}
const stdinText = Buffer.concat(chunks).toString("utf8");
if (process.env.AWSL_FAKE_PI_CAPTURE) {
  appendFileSync(
    process.env.AWSL_FAKE_PI_CAPTURE,
    `${JSON.stringify({ argv, cwd: process.cwd(), stdin: stdinText })}\n`,
    "utf8",
  );
}

let model = "claude-sonnet-5-5";
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--model" && argv[i + 1]) {
    const raw = argv[++i];
    const slash = raw.indexOf("/");
    model = slash === -1 ? raw : raw.slice(slash + 1);
  }
}

const fileResultMatch =
  /Write the exact UTF-8 JSON result to this file, replacing its current contents: "([^"]+)"/.exec(
    stdinText,
  );
const structuredMatch = stdinText.includes("<awsl-structured-output>");

const sessionId = "019a0000-0000-7000-8000-000000000001";
const writeEvent = (obj) => {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
};

writeEvent({
  type: "session",
  version: 3,
  id: sessionId,
  timestamp: "2026-11-30T00:00:00.000Z",
  cwd: process.cwd(),
});

writeEvent({ type: "agent_start" });
writeEvent({ type: "turn_start" });
writeEvent({
  type: "tool_execution_start",
  toolCallId: "call_read_1",
  toolName: "read",
  args: { path: "README.md" },
});
writeEvent({
  type: "tool_execution_end",
  toolCallId: "call_read_1",
  toolName: "read",
  result: { content: [{ type: "text", text: "ok" }] },
  isError: false,
  durationMs: 2,
});

let responseText = `echo:${stdinText.trim().slice(-32)}`;
if (fileResultMatch?.[1]) {
  const resultPath = fileResultMatch[1];
  const payload = { ok: true, length: stdinText.length };
  writeFileSync(resultPath, JSON.stringify(payload), "utf8");
  responseText = JSON.stringify({ result_path: resultPath });
} else if (structuredMatch) {
  responseText = JSON.stringify({
    ok: true,
    echo: stdinText.trim().slice(-16),
  });
}

const assistantMessage = {
  role: "assistant",
  content: [{ type: "text", text: responseText }],
  api: "anthropic-messages",
  provider: "ais",
  model,
  usage: {
    input: 16,
    output: 6,
    cacheRead: 4,
    cacheWrite: 2,
    reasoning: 2,
    totalTokens: 28,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 1764460800000,
};

writeEvent({
  type: "message_end",
  message: assistantMessage,
});
writeEvent({
  type: "turn_end",
  message: assistantMessage,
  toolResults: [],
});
writeEvent({
  type: "agent_end",
  messages: [assistantMessage],
  willRetry: false,
});
writeEvent({
  type: "agent_settled",
  aborted: false,
});
