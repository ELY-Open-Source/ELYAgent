import { expect, test } from "nsh/test";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import {
  agentModels,
  buildCustomDecl,
  canEnableAgent,
  classifyAgentError,
  EMPTY_CUSTOM_DRAFT,
  formatVersion,
  isValidModelId,
  loginCommand,
  splitArgs,
} from "./agents";

function sampleAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["npx", "-y", "claude-acp"] },
    builtin: true,
    found: { id: "claude", path: "/usr/bin/claude", version: { Ok: "2.1.114" } },
    enabled: { on: true, models: ["sonnet"], manual: ["custom-1"] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
    ...overrides,
  };
}

test("splitArgs handles whitespace, quotes, and rejects unclosed quotes", () => {
  expect(splitArgs("npx -y @acp/server")).toEqual(["npx", "-y", "@acp/server"]);
  expect(splitArgs('my-acp --config "a b/c.json" --flag')).toEqual(["my-acp", "--config", "a b/c.json", "--flag"]);
  expect(splitArgs("my-acp 'two words'")).toEqual(["my-acp", "two words"]);
  expect(splitArgs("   ")).toEqual([]);
  expect(splitArgs('my-acp "unclosed')).toBe(null);
});

test("buildCustomDecl validates fields and constructs Decl with optional main and worker params", () => {
  const minimal = buildCustomDecl({
    ...EMPTY_CUSTOM_DRAFT,
    id: "my-acp",
    name: "My ACP",
    detect: "my-acp",
    command: "my-acp --stdio",
  });
  expect(minimal).toEqual({ id: "my-acp", name: "My ACP", detect: "my-acp", command: ["my-acp", "--stdio"] });

  const full = buildCustomDecl({
    id: "custom-2",
    name: "Custom Two",
    detect: "custom2",
    command: "custom2 acp",
    mainMode: "default",
    mainArgs: "--fast",
    workerMode: "read-only",
    workerArgs: "--sandbox --strict",
  });
  expect(full).toEqual({
    id: "custom-2",
    name: "Custom Two",
    detect: "custom2",
    command: ["custom2", "acp"],
    main: { mode: "default", args: ["--fast"] },
    worker: { mode: "read-only", args: ["--sandbox", "--strict"] },
  });

  // Invalid IDs, missing command, spaces in detect/mode, or unclosed quotes return null.
  expect(buildCustomDecl({ ...EMPTY_CUSTOM_DRAFT, id: "Bad_ID", name: "X", detect: "x", command: "x" })).toBe(null);
  expect(buildCustomDecl({ ...EMPTY_CUSTOM_DRAFT, id: "ok", name: "  ", detect: "x", command: "x" })).toBe(null);
  expect(buildCustomDecl({ ...EMPTY_CUSTOM_DRAFT, id: "ok", name: "X", detect: "has space", command: "x" })).toBe(null);
  expect(buildCustomDecl({ ...EMPTY_CUSTOM_DRAFT, id: "ok", name: "X", detect: "x", command: "" })).toBe(null);
  expect(buildCustomDecl({ ...EMPTY_CUSTOM_DRAFT, id: "ok", name: "X", detect: "x", command: "x", workerMode: "bad mode" })).toBe(null);
  expect(buildCustomDecl({ ...EMPTY_CUSTOM_DRAFT, id: "ok", name: "X", detect: "x", command: 'x "bad' })).toBe(null);
});

test("agentModels merges catalog, manual, and already-enabled models without duplicates", () => {
  const info = sampleAgent({
    enabled: { on: true, models: ["opus", "legacy-enabled"], manual: ["custom-1", "opus"] },
  });
  const rows = agentModels(info, {
    models: [
      { id: "opus", name: "Opus 4.6" },
      { id: "sonnet", name: "Sonnet 4.6" },
    ],
    current: "opus",
    levels: [],
  });
  expect(rows).toEqual([
    { id: "opus", name: "Opus 4.6", enabled: true, manual: true },
    { id: "sonnet", name: "Sonnet 4.6", enabled: false, manual: false },
    { id: "custom-1", name: "custom-1", enabled: false, manual: true },
    { id: "legacy-enabled", name: "legacy-enabled", enabled: true, manual: false },
  ]);
});

test("version formatting, enable gating, model validation, and error classification", () => {
  expect(formatVersion(sampleAgent())).toEqual({ key: null, text: "2.1.114", full: null });
  expect(formatVersion(sampleAgent({ found: null }))).toEqual({ key: "agents.not_installed", text: null, full: null });
  expect(formatVersion(sampleAgent({ found: { id: "claude", path: "/bin/c", version: { Err: "timeout" } } }))).toEqual({
    key: "agents.version.unknown",
    text: null,
    full: null,
  });

  expect(canEnableAgent(sampleAgent())).toBe(true);
  expect(canEnableAgent(sampleAgent({ found: null }))).toBe(false);
  expect(canEnableAgent(sampleAgent({ checking: true, login: false }))).toBe(false);
  expect(canEnableAgent(sampleAgent({ fit: "unusable" }))).toBe(false);
  expect(canEnableAgent(sampleAgent({ fit: "main_only" }))).toBe(true);

  expect(isValidModelId("claude-opus-4-6")).toBe(true);
  expect(isValidModelId("bad model")).toBe(false);
  expect(isValidModelId("   ")).toBe(false);

  expect(classifyAgentError(new Failed({ kind: "duplicate", message: "dup" }))).toEqual({ key: "agents.error.duplicate", raw: null });
  expect(classifyAgentError(new Failed({ kind: "invalid", message: "bad" }))).toEqual({ key: "agents.error.invalid", raw: null });
  expect(classifyAgentError(new Failed({ kind: "not_installed", message: "no" }))).toEqual({ key: "agents.error.not_installed", raw: null });
  expect(classifyAgentError(new Failed({ kind: "unusable", message: "fail" }))).toEqual({ key: "agents.error.unusable", raw: null });
  expect(classifyAgentError(new Failed({ kind: "needs_login", message: "Authentication required" }))).toEqual({
    key: "agents.error.needs_login",
    raw: "Authentication required",
  });
  expect(classifyAgentError(new Failed({ kind: "needs_login", message: "   " }))).toEqual({
    key: "agents.error.needs_login",
    raw: null,
  });
  expect(classifyAgentError(new Error("boom"))).toEqual({ key: "agents.error.failed", raw: null });
});

test("formatVersion shows the first x.y.z and keeps the whole output, or shows the output as it is when it has none (T189)", () => {
  const shown = (raw: string) => {
    const { text, full } = formatVersion(sampleAgent({ found: { id: "claude", path: "/bin/c", version: { Ok: raw } } }));
    return [text, full];
  };
  for (const [raw, text] of [
    ["2.1.353 (Claude Code)", "2.1.353"],
    ["codex-cli 0.179.0", "0.179.0"],
    ["devin 3000.17.16 (fd34b432f577)", "3000.17.16"],
    ["grok 1.0.112 (87734434fd21) [stable]", "1.0.112"],
    ["v1.2.3-beta.4", "1.2.3"],
    ["cli 1.2.3 (node 20.11.0)", "1.2.3"],
  ]) {
    expect(shown(raw)).toEqual([text, raw]);
  }
  for (const raw of ["1.0", "nightly (fd34b43)"]) expect(shown(raw)).toEqual([raw, null]);
});

test("loginCommand puts env first and single-quotes empty parts and parts with shell characters", () => {
  const decl = { id: "x", name: "X", detect: "x", command: ["npx", "-y", "my agent"] };
  expect(loginCommand(decl, { args: ["login", 'say "hi"'], env: { A: "1", B: "two words" } })).toBe(`A=1 B='two words' npx -y 'my agent' login 'say "hi"'`);
  expect(loginCommand(decl, { args: ["", "it's", "a&b", "--url=https://x.io/a"], env: {} })).toBe(`npx -y 'my agent' '' 'it'\\''s' 'a&b' '--url=https://x.io/a'`);
});
