import { expect, test } from "nsh/test";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Workflow } from "../protocol/Workflow";
import { agentChoices, cachedLevelsFor, canSend, defaultWorkflow, formatAgentChoice, pickAgent, pickLevel, pickWorkflow, workflowChoices } from "./model";

const mkAgent = (id: string, name: string, opts: { found?: boolean; on?: boolean; fit?: AgentInfo["fit"]; models?: string[] } = {}): AgentInfo => ({
  decl: { id, name, detect: id, command: [id] },
  builtin: true,
  found: opts.found === false ? null : { id, path: `/bin/${id}`, version: { Ok: "1.0" } },
  enabled: { on: opts.on ?? true, models: opts.models ?? [], manual: [] },
  checks: null,
  fit: opts.fit ?? "worker",
  checking: false,
});

const mkWorkflow = (name: string, isDefault = false): Workflow => ({
  name,
  roles: [],
  prompt: "",
  default: isDefault,
  builtin: name === "ely",
});

test("agentChoices keeps only installed, enabled, usable agents and their enabled models", () => {
  const agents = [
    mkAgent("claude", "Claude Code", { models: ["opus", "sonnet"] }),
    mkAgent("codex", "Codex", { on: false, models: ["gpt"] }),
    mkAgent("missing", "Missing", { found: false, models: ["m1"] }),
    mkAgent("broken", "Broken", { fit: "unusable", models: ["m2"] }),
    mkAgent("opencode", "OpenCode", { models: [] }),
  ];
  const choices = agentChoices(agents);
  expect(choices.map((c) => ({ agent: c.agent, model: c.model, group: c.group, display: c.display }))).toEqual([
    { agent: "claude", model: "opus", group: "Claude Code", display: "Claude Code / opus" },
    { agent: "claude", model: "sonnet", group: "Claude Code", display: "Claude Code / sonnet" },
    { agent: "opencode", model: null, group: null, display: "OpenCode" },
  ]);
});

test("formatAgentChoice uses agent display name when known and falls back to id", () => {
  const agents = [mkAgent("claude", "Claude Code")];
  expect(formatAgentChoice("claude", "opus", agents)).toBe("Claude Code / opus");
  expect(formatAgentChoice("claude", null, agents)).toBe("Claude Code");
  expect(formatAgentChoice("custom", "v2", agents)).toBe("custom / v2");
  expect(formatAgentChoice("custom", undefined, agents)).toBe("custom");
});

test("defaultWorkflow and pickWorkflow prefer the default workflow and fall back cleanly", () => {
  const workflows = [mkWorkflow("custom"), mkWorkflow("ely", true)];
  expect(defaultWorkflow(workflows)).toBe("ely");
  expect(pickWorkflow(workflows, null)).toBe("ely");
  expect(pickWorkflow(workflows, "custom")).toBe("custom");
  expect(pickWorkflow(workflows, "deleted")).toBe("ely");
  expect(workflowChoices(workflows).map((w) => w.value)).toEqual(["custom", "ely"]);
  expect(defaultWorkflow([])).toBeNull();
});

test("pickAgent keeps exact match, falls back to same agent, then first enabled choice", () => {
  const choices = agentChoices([
    mkAgent("claude", "Claude Code", { models: ["opus", "sonnet"] }),
    mkAgent("opencode", "OpenCode"),
  ]);
  expect(pickAgent(choices, "claude", "sonnet")?.display).toBe("Claude Code / sonnet");
  expect(pickAgent(choices, "claude", "removed")?.display).toBe("Claude Code / opus");
  expect(pickAgent(choices, "gone", null)?.display).toBe("Claude Code / opus");
  expect(pickAgent([], "claude", null)).toBeNull();
});

test("canSend enforces online, non-blank text, in-flight guard, ready flag, and draft target selection", () => {
  const base = { text: "hello", online: true, sending: false, locked: false, swarm: false, agent: "claude", workflow: null };
  expect(canSend(base)).toBe(true);
  expect(canSend({ ...base, ready: false })).toBe(false);
  expect(canSend({ ...base, text: "   \n  " })).toBe(false);
  expect(canSend({ ...base, online: false })).toBe(false);
  expect(canSend({ ...base, sending: true })).toBe(false);
  expect(canSend({ ...base, agent: null })).toBe(false);
  expect(canSend({ ...base, swarm: true, workflow: null })).toBe(false);
  expect(canSend({ ...base, swarm: true, workflow: "ely" })).toBe(true);
  expect(canSend({ ...base, locked: true, agent: null, workflow: null })).toBe(true);
});

test("cachedLevelsFor returns levels only when cached catalog applies to the active model, and pickLevel drops stale values", () => {
  const levels = [
    { id: "low", name: "Low" },
    { id: "high", name: "High" },
  ];
  const opusCat = { models: [{ id: "opus", name: "Opus" }], current: "opus", levels };
  const modelLessCat = { models: [], current: null, levels };
  expect(cachedLevelsFor(null, "opus")).toEqual([]);
  expect(cachedLevelsFor({ models: [], current: "opus", levels: [] }, "opus")).toEqual([]);
  expect(cachedLevelsFor(opusCat, "opus")).toEqual(levels);
  expect(cachedLevelsFor(opusCat, null)).toEqual(levels);
  expect(cachedLevelsFor(opusCat, "sonnet")).toEqual([]);
  expect(cachedLevelsFor(modelLessCat, "custom")).toEqual(levels);

  expect(pickLevel(levels, "high")).toBe("high");
  expect(pickLevel(levels, "max")).toBeNull();
  expect(pickLevel(levels, null)).toBeNull();
  expect(pickLevel([], "high")).toBeNull();
});
