# Changelog

All notable changes to this project will be documented in this file.

## 0.5.0 - 2026-11-30

### Added

- Add native Pi Coding Agent (`pi`) provider compatibility (`--provider pi`,
  `AWSL_PI_COMMAND`, `[providers.pi]`, and `awsl doctor` checks), including
  `--mode json --no-session` event stream handling, bounded tool-use forensic
  trails, cumulative token accounting (`cacheRead` / `cacheWrite` /
  `reasoning`), structured JSON output validation with private file-backed spill
  for oversized prompts, and native routing settings fingerprinting across `run`
  and `resume`. Existing Codex, Claude, and `agy` durable fingerprints remain
  unchanged when `providers.pi` uses built-in defaults.

## 0.4.0 - 2026-11-24

### Added

- Add native Antigravity CLI (`agy`) provider compatibility (`--provider agy`,
  `AWSL_AGY_COMMAND`, `[providers.agy]`, and `awsl doctor` checks), including
  `stream-json` input/output handling, bounded tool-use forensic trails,
  reasoning/cached token accounting, private file-backed spill for oversized
  prompts and structured outputs, and run-pinned `--agy-permission-mode`
  (`providers.agy.permission_mode`) across `run` and `resume`. Existing Codex
  and Claude durable fingerprints remain unchanged when `providers.agy` uses
  built-in defaults.

## 0.3.7 - 2026-11-15

### Fixed

- Remove private JSON artifact directories together with model-created helper
  files, so cleanup does not replace a completed Codex result with an
  `ENOTEMPTY` failure. Auxiliary symlinks are removed without following their
  targets.

## 0.3.6 - 2026-09-29

### Fixed

- Accept bounded provider tool-use trails in completed journal records so runs
  can finish and resume after agents use tools.

## 0.3.5 - 2026-09-29

### Fixed

- Accept Claude user context in stream-json output, including text and mixed
  content blocks, while retaining tool-result error digests. User context is
  ignored rather than included in the assistant result.
- Show persistence error messages and their cause chains in CLI diagnostics,
  applying secret redaction to each message and handling cyclic causes.

## 0.3.4 - 2026-09-12

### Added

- Record a bounded tool-use trail on every completed agent call and persist it
  in the run journal (`completed.result.toolUses`). Each entry carries the tool
  name plus a byte-capped digest of its input (and, for Claude, an error digest
  when the tool result was an error; for Codex `command_execution`, the exit
  code). The trail is capped at 128 entries and 240 bytes per field, so
  post-run forensics can prove whether an agent actually issued its commands
  without bloating journals.

## 0.3.3 - 2026-09-11

### Fixed

- Ignore non-init Claude `system` stream subtypes (`hook_started`,
  `hook_response`, `thinking_tokens`, ...) instead of failing the stream.
  Claude CLI 2.1.268 emits these informational events, which made every
  Claude-provider call fail with `unsupported system subtype`. Duplicate
  `init` events still fail closed.

## 0.3.2 - 2026-09-08

- Add `--codex-sandbox` to `run` and `resume`, and the Codex-only
  `providers.codex.sandbox_mode` setting. Explicit run permissions reach native
  Codex even when workflows use unnamed agents. Existing defaults are unchanged.
- Include sandbox selection in the behavior fingerprint; resume requires the
  original effective permissions and rejects drift before launching a provider.

## 0.3.1 - 2026-08-20

### Changed

- Route the default Codex `fast` tier to `gpt-5.6-luna` at low reasoning
  effort, while preserving the existing Claude Haiku, Codex balanced, and
  Codex strong mappings.

## 0.3.0 - 2026-08-19

### Added

- Add versioned run timing summaries to JSON terminal envelopes and `awsl runs
  show`, including attempts, resume idle time, phase parallelism, and per-call
  queue/execution/retry durations derived from durable lifecycle events.

- Publish `awsl-workflow@1` as an implementation-backed portable workflow ABI
  proposal, with explicit source, runtime, failure, replay, and non-goal
  boundaries.
- Add a five-workflow gallery for code review, knowledge compilation, incident
  investigation, isolated migration, and research synthesis.
- Add `awsl init` with a compact starter and selectable gallery templates,
  using create-only writes so existing workflow files are never overwritten.
- Add `awsl demo`, a built-in three-logical-call parallel workflow with a
  default 8k output-token gate, explicit active-call overshoot semantics, and
  full durable-run behavior.

- Add `awsl --install-skills` to install the bundled awsl Codex Skill in the
  user-level `~/.agents/skills` directory.
- Add bounded retries for explicitly recoverable, zero-output provider
  failures, with Codex transient-failure classification and `call.retrying`
  lifecycle events.

### Changed

- Position awsl as the Agent Workflow State Layer: a Codex-verified, durable
  local runtime for compatible Claude Code Workflows, while keeping
  authenticated Claude acceptance as an explicit evidence gap.

### Security

- Pin the patched transitive `nanoid@3.3.18` used by the development toolchain.

## 0.2.0 - 2026-08-06

### Added

- Stable `awsl-workflow@1` ABI reporting and agent-oriented CLI help with
  examples, input rules, output semantics, and nested command discovery.
- Runnable research, code-review, worktree, and durable-resume example
  workflows with offline contract tests.
- Public positioning, migration, contribution, and community guidance.

### Changed

- Accept strictly branded provider semantic versions without a patch-version
  allowlist, report unverified versions, and base doctor readiness on the
  selected provider while preserving exact-version resume pins.
- Improve npm discovery metadata and the repository onboarding experience.

### Fixed

- Make `awsl help`, nested help paths, and an empty invocation exit successfully,
  while rejecting unknown nested commands instead of showing misleading help.
- Update the transitive `fast-uri` dependency to the patched `3.1.5` release.

## 0.1.1 - 2026-07-30

### Fixed

- Allow Codex workflows to run from non-Git working directories.
- Preserve the original provider failure when output-token usage is
  indeterminate.

## 0.1.0 - 2026-07-30

### Added

- JavaScript workflow compilation and deterministic worker execution.
- Codex and Claude CLI provider adapters with fixed-provider workflow trees.
- Agent, parallel, pipeline, phase, log, child-workflow, budget, and worktree
  APIs.
- Durable run state, longest-prefix resume, lifecycle signals, and versioned
  JSONL events.
- Provider Pin V2 for configured native models and attempt-scoped retained
  worktree paths across resume.
- CLI inspection, configuration provenance, doctor, run management, and
  pretty/JSON/JSONL output.
- Package install smoke tests, an independently authored 19-call orchestration
  profile, a reviewed synthetic 2.1.218-informed replay, and a deterministic
  CycloneDX SBOM.
- Public npm package identity `@xhinliang/awsl` with the `awsl` executable.

### Security

- Private state modes, direct process spawning, strict paths and JSON, bounded
  inputs and durable outputs, descendant cleanup, defensive redaction,
  regex-schema rejection, and fail-closed agent policy negotiation.

Compatibility is limited to behaviors supported by evidence in
`docs/compatibility/claude-code-2.1.218.md`; this entry does not certify
universal Claude Code equivalence.
