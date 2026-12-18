import { describe, expect, test } from "nsh/test";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Workflow } from "../protocol/Workflow";
import {
  buildWorkflow,
  classifyWorkflowError,
  duplicateDraft,
  isDraftDirty,
  newWorkflowDraft,
  nextCopyName,
  selectableAgents,
  selectableModels,
  toDraft,
} from "./workflows";

function makeAgent(id: string, fit: AgentInfo["fit"], on: boolean, models: string[] = []): AgentInfo {
  return {
    decl: {
      id,
      name: id[0].toUpperCase() + id.slice(1),
      detect: id,
      command: [id, "acp"],
    },
    builtin: true,
    found: { id, path: `/usr/bin/${id}`, version: { Ok: "1.0.0" } },
    enabled: { on, models, manual: [] },
    checks: null,
    fit,
    checking: false, login: false,
  };
}

const ELY: Workflow = {
  name: "ely",
  roles: [
    { name: "main", agent: "claude", model: "claude-opus-5-5", level: "medium" },
    { name: "reviewer", agent: "codex", model: "gpt-6.2-sol", level: "high" },
    { name: "writer", agent: "agy", model: "gemini-4-neon", level: "medium" },
  ],
  prompt: "Rules.\n",
  default: true,
  builtin: true,
};

describe("settings workflows model", () => {
  test("selectableAgents and selectableModels enforce enabled state and Worker fit", () => {
    const agents = [
      makeAgent("claude", "worker", true, ["claude-opus-5-5"]),
      makeAgent("pi", "main_only", true, ["pi-1"]),
      makeAgent("codex", "worker", false, ["gpt-6.2-sol"]),
      makeAgent("broken", "unusable", true, ["x"]),
      makeAgent("custom-pending", "main_only", true, []),
    ];

    expect(selectableAgents(agents).map((a) => a.decl.id)).toEqual(["claude"]);
    expect(selectableModels(agents, "claude")).toEqual(["claude-opus-5-5"]);
    expect(selectableModels(agents, "codex")).toEqual([]);
    expect(selectableModels(agents, "missing")).toEqual([]);

    // Core workflow format forbids "-" and whitespace model IDs; selectableModels filters them so Default ("-") never collides.
    const withReserved = [makeAgent("claude", "worker", true, ["-", "bad model", "claude-opus-5-5"])];
    expect(selectableModels(withReserved, "claude")).toEqual(["claude-opus-5-5"]);
  });

  test("duplicateDraft picks a unique valid name, leaves an older file's main line out, and strips unavailable agents/models", () => {
    const agents = [
      makeAgent("claude", "worker", true, ["claude-sonnet-4"]),
      makeAgent("codex", "worker", true, ["gpt-6.2-sol"]),
      makeAgent("agy", "worker", false, ["gemini-4-neon"]),
    ];
    let seq = 1;
    const dup = duplicateDraft(ELY, [ELY, { ...ELY, name: "ely-copy", builtin: false, default: false }], agents, () => seq++);
    expect(dup.name).toBe("ely-copy-2");
    expect(dup.builtin).toBe(false);
    expect(dup.default).toBe(false);
    expect(dup.roles).toEqual([
      { key: 1, name: "reviewer", agent: "codex", model: "gpt-6.2-sol", level: "high" },
      { key: 2, name: "writer", agent: "", model: "", level: "medium" },
    ]);
    expect(nextCopyName("a".repeat(64), []).length).toBe(64);
  });

  test("buildWorkflow validates names, role limits, single-word fields, and enabled agents/models", () => {
    const agents = [
      makeAgent("claude", "worker", true, ["claude-opus-5-5"]),
      makeAgent("pi", "main_only", true, ["pi-1"]),
      makeAgent("codex", "worker", false, ["gpt-6.2-sol"]),
    ];
    let seq = 1;
    const base = newWorkflowDraft();
    expect(base.roles).toEqual([]);
    base.name = "qa-flow";
    base.roles.push({ key: seq++, name: "tester", agent: "claude", model: "claude-opus-5-5", level: "high" });
    base.prompt = "Run tests.\n";

    const ok = buildWorkflow(base, agents);
    expect(ok).toEqual({
      ok: true,
      workflow: {
        name: "qa-flow",
        roles: [{ name: "tester", agent: "claude", model: "claude-opus-5-5", level: "high" }],
        prompt: "Run tests.\n",
        default: false,
        builtin: false,
      },
    });

    expect(buildWorkflow({ ...base, name: "Bad Name" }, agents)).toEqual({ ok: false, error: "workflows.error.name" });
    expect(buildWorkflow({ ...base, name: "ely" }, agents)).toEqual({ ok: false, error: "workflows.error.builtin" });
    const editedEly = buildWorkflow(
      { ...base, mode: "saved", previous: "ely", builtin: true, default: true, name: "ely" },
      agents,
    );
    expect(editedEly.ok).toBe(true);
    if (editedEly.ok) {
      expect(editedEly.workflow.name).toBe("ely");
      expect(editedEly.workflow.builtin).toBe(true);
    }
    expect(
      buildWorkflow(
        { ...base, roles: [{ key: 9, name: "tester", agent: "pi", model: "", level: "" }] },
        agents,
      ),
    ).toEqual({ ok: false, error: "workflows.error.not_worker" });
    expect(
      buildWorkflow(
        { ...base, roles: [{ key: 9, name: "tester", agent: "codex", model: "", level: "" }] },
        agents,
      ),
    ).toEqual({ ok: false, error: "workflows.error.role_agent" });
    expect(
      buildWorkflow(
        { ...base, roles: [{ key: 9, name: "tester", agent: "claude", model: "disabled-m", level: "" }] },
        agents,
      ),
    ).toEqual({ ok: false, error: "workflows.error.invalid" });
    expect(
      buildWorkflow(
        { ...base, roles: [{ key: 9, name: "tester", agent: "claude", model: "", level: "-" }] },
        agents,
      ),
    ).toEqual({ ok: false, error: "workflows.error.role_field" });

    expect(buildWorkflow({ ...base, roles: [{ key: 9, name: "main", agent: "claude", model: "", level: "" }] }, agents)).toEqual({ ok: false, error: "workflows.error.role_name" });
    expect(buildWorkflow({ ...base, roles: [{ key: 9, name: "a".repeat(249), agent: "claude", model: "", level: "" }] }, agents).ok).toBe(true);
    expect(buildWorkflow({ ...base, roles: [{ key: 9, name: "a".repeat(250), agent: "claude", model: "", level: "" }] }, agents)).toEqual({ ok: false, error: "workflows.error.role_name" });
    const nineWorkers = Array.from({ length: 9 }, (_, i) => ({ key: 20 + i, name: `w${i}`, agent: "claude", model: "", level: "" }));
    expect(buildWorkflow({ ...base, roles: nineWorkers }, agents)).toEqual({
      ok: false,
      error: "workflows.error.max_workers",
    });
  });

  test("isDraftDirty and classifyWorkflowError handle saved diffs and Core error kinds", () => {
    let seq = 1;
    const saved: Workflow = {
      name: "mine",
      roles: [{ name: "main", agent: "claude", model: null, level: "medium" }, { name: "tester", agent: "claude", model: null, level: null }],
      prompt: "Go.\n",
      default: false,
      builtin: false,
    };
    const draft = toDraft(saved, () => seq++);
    expect(draft.roles.map((r) => r.name)).toEqual(["tester"]);
    expect(isDraftDirty(draft, saved)).toBe(false);
    expect(isDraftDirty({ ...draft, prompt: "Changed.\n" }, saved)).toBe(true);
    expect(isDraftDirty({ ...draft, name: "renamed" }, saved)).toBe(true);

    expect(classifyWorkflowError(new Failed({ kind: "duplicate", message: "exists" }))).toBe("workflows.error.duplicate");
    expect(classifyWorkflowError(new Failed({ kind: "not_worker", message: "no" }))).toBe("workflows.error.not_worker");
    expect(classifyWorkflowError(new Failed({ kind: "agent_disabled", message: "off" }))).toBe("workflows.error.role_agent");
    expect(classifyWorkflowError(new Failed({ kind: "model_disabled", message: "off" }))).toBe("workflows.error.invalid");
    expect(classifyWorkflowError(new Failed({ kind: "builtin", message: "ro" }))).toBe("workflows.error.builtin");
    expect(classifyWorkflowError(new Failed({ kind: "workflow_not_found", message: "404" }))).toBe(
      "workflows.error.not_found",
    );
    expect(classifyWorkflowError(new Failed({ kind: "invalid", message: "bad" }))).toBe("workflows.error.invalid");
    expect(classifyWorkflowError(new Error("boom"))).toBe("workflows.error.failed");
  });
});
