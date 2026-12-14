import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Role } from "../protocol/Role";
import type { Workflow } from "../protocol/Workflow";

export const BUILTIN_WORKFLOW = "ely";
export const MAIN_ROLE = "main";
export const MAX_WORKERS = 8;
/** Sentinel value for the "Default" model option; Core rejects "-" as a real model name so it never collides. */
export const DEFAULT_MODEL_VALUE = "-";

const WORD_RE = /^[a-z0-9-]+$/;

export type RoleDraft = {
  key: number;
  locked: boolean;
  name: string;
  agent: string;
  model: string;
  level: string;
};

export type WorkflowDraft = {
  mode: "saved" | "new";
  previous: string | null;
  builtin: boolean;
  default: boolean;
  name: string;
  roles: RoleDraft[];
  prompt: string;
};

export type WorkflowErrorKey =
  | "workflows.error.name"
  | "workflows.error.role_name"
  | "workflows.error.role_agent"
  | "workflows.error.role_field"
  | "workflows.error.max_workers"
  | "workflows.error.duplicate"
  | "workflows.error.not_worker"
  | "workflows.error.builtin"
  | "workflows.error.not_found"
  | "workflows.error.invalid"
  | "workflows.error.failed";

export function isValidWord(text: string): boolean {
  return text.length > 0 && WORD_RE.test(text);
}

export function isValidWorkflowName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && isValidWord(name);
}

export function isValidSingleWord(text: string): boolean {
  return text.length > 0 && text !== "-" && !/\s/.test(text);
}

/** Agents selectable in the workflow editor: enabled only; main excludes unusable, Worker requires Worker self-check fit. */
export function selectableAgents(agents: readonly AgentInfo[], isMain: boolean): AgentInfo[] {
  return agents.filter((a) => a.enabled.on && (isMain ? a.fit !== "unusable" : a.fit === "worker"));
}

/** Models selectable for an agent in the workflow editor: only enabled single-word models valid in Core workflow format. */
export function selectableModels(agents: readonly AgentInfo[], agentId: string): string[] {
  const info = agents.find((a) => a.decl.id === agentId && a.enabled.on);
  return info ? info.enabled.models.filter(isValidSingleWord) : [];
}

/** Converts a saved workflow into an editable draft with stable role keys, keeping `main` first. */
export function toDraft(workflow: Workflow, nextKey: () => number): WorkflowDraft {
  const ordered = [
    ...workflow.roles.filter((r) => r.name === MAIN_ROLE),
    ...workflow.roles.filter((r) => r.name !== MAIN_ROLE),
  ];
  return {
    mode: "saved",
    previous: workflow.name,
    builtin: workflow.builtin,
    default: workflow.default,
    name: workflow.name,
    roles: ordered.map((r) => ({
      key: nextKey(),
      locked: r.name === MAIN_ROLE,
      name: r.name,
      agent: r.agent,
      model: r.model ?? "",
      level: r.level ?? "",
    })),
    prompt: workflow.prompt,
  };
}

/** Creates a blank new workflow draft with a `main` role prefilled from the first enabled main-capable agent. */
export function newWorkflowDraft(agents: readonly AgentInfo[], nextKey: () => number): WorkflowDraft {
  const firstMain = selectableAgents(agents, true)[0]?.decl.id ?? "";
  return {
    mode: "new",
    previous: null,
    builtin: false,
    default: false,
    name: "",
    roles: [{ key: nextKey(), locked: true, name: MAIN_ROLE, agent: firstMain, model: "", level: "" }],
    prompt: "",
  };
}

/** Picks a unique valid copy name (`<base>-copy`, `<base>-copy-2`, ...) within Core's 64-char limit. */
export function nextCopyName(base: string, existing: readonly Workflow[]): string {
  const taken = new Set(existing.map((w) => w.name));
  taken.add(BUILTIN_WORKFLOW);
  const trimBase = (suffix: string) => {
    const maxBase = Math.max(1, 64 - suffix.length);
    return `${base.slice(0, maxBase).replace(/-+$/, "") || "w"}${suffix}`;
  };
  const first = trimBase("-copy");
  if (!taken.has(first)) return first;
  for (let i = 2; i < 10_000; i++) {
    const candidate = trimBase(`-copy-${i}`);
    if (!taken.has(candidate)) return candidate;
  }
  return trimBase(`-copy-${Date.now()}`);
}

/** Duplicates any workflow (including read-only built-in `ely`) into an editable new draft, clearing unavailable agents/models. */
export function duplicateDraft(
  source: Workflow,
  existing: readonly Workflow[],
  agents: readonly AgentInfo[],
  nextKey: () => number,
): WorkflowDraft {
  const ordered = [
    ...source.roles.filter((r) => r.name === MAIN_ROLE),
    ...source.roles.filter((r) => r.name !== MAIN_ROLE),
  ];
  const mainIds = new Set(selectableAgents(agents, true).map((a) => a.decl.id));
  const workerIds = new Set(selectableAgents(agents, false).map((a) => a.decl.id));
  return {
    mode: "new",
    previous: null,
    builtin: false,
    default: false,
    name: nextCopyName(source.name, existing),
    roles: ordered.map((r) => {
      const isMain = r.name === MAIN_ROLE;
      const allowed = isMain ? mainIds : workerIds;
      const agent = allowed.has(r.agent) ? r.agent : "";
      const models = agent ? selectableModels(agents, agent) : [];
      const model = r.model && models.includes(r.model) ? r.model : "";
      return {
        key: nextKey(),
        locked: isMain,
        name: r.name,
        agent,
        model,
        level: r.level ?? "",
      };
    }),
    prompt: source.prompt,
  };
}

/** Returns true when a draft differs from its saved workflow (or has not been saved yet). */
export function isDraftDirty(draft: WorkflowDraft, saved: Workflow | undefined): boolean {
  if (draft.mode === "new" || !saved) return true;
  if (draft.name.trim() !== saved.name) return true;
  if (draft.prompt !== saved.prompt) return true;
  const savedOrdered = [
    ...saved.roles.filter((r) => r.name === MAIN_ROLE),
    ...saved.roles.filter((r) => r.name !== MAIN_ROLE),
  ];
  if (draft.roles.length !== savedOrdered.length) return true;
  for (let i = 0; i < draft.roles.length; i++) {
    const a = draft.roles[i];
    const b = savedOrdered[i];
    if (a.name.trim() !== b.name) return true;
    if (a.agent.trim() !== b.agent) return true;
    if ((a.model.trim() || null) !== (b.model ?? null)) return true;
    if ((a.level.trim() || null) !== (b.level ?? null)) return true;
  }
  return false;
}

/** Validates a draft against Core's workflow rules and currently enabled agents/models. */
export function buildWorkflow(
  draft: WorkflowDraft,
  agents: readonly AgentInfo[],
): { ok: true; workflow: Workflow } | { ok: false; error: WorkflowErrorKey } {
  const name = draft.name.trim();
  if (!isValidWorkflowName(name)) return { ok: false, error: "workflows.error.name" };
  const editingBuiltin = draft.mode === "saved" && draft.builtin && draft.previous === BUILTIN_WORKFLOW;
  if (name === BUILTIN_WORKFLOW && !editingBuiltin) return { ok: false, error: "workflows.error.builtin" };

  const mainIds = new Set(selectableAgents(agents, true).map((a) => a.decl.id));
  const workerIds = new Set(selectableAgents(agents, false).map((a) => a.decl.id));
  const byId = new Map(agents.map((a) => [a.decl.id, a]));
  const seen = new Set<string>();
  const roles: Role[] = [];
  let hasMain = false;

  for (const row of draft.roles) {
    const rname = row.name.trim();
    if (!isValidWord(rname) || seen.has(rname)) return { ok: false, error: "workflows.error.role_name" };
    seen.add(rname);
    const isMain = rname === MAIN_ROLE;
    if (isMain) hasMain = true;

    const agent = row.agent.trim();
    if (!agent) return { ok: false, error: "workflows.error.role_agent" };
    if (!isValidSingleWord(agent)) return { ok: false, error: "workflows.error.role_field" };
    const allowed = isMain ? mainIds : workerIds;
    if (!allowed.has(agent)) {
      const info = byId.get(agent);
      if (!isMain && info && info.enabled.on && info.fit !== "worker") {
        return { ok: false, error: "workflows.error.not_worker" };
      }
      return { ok: false, error: "workflows.error.role_agent" };
    }

    const model = row.model.trim();
    if (model) {
      if (!isValidSingleWord(model)) return { ok: false, error: "workflows.error.role_field" };
      if (!selectableModels(agents, agent).includes(model)) {
        return { ok: false, error: "workflows.error.invalid" };
      }
    }

    const level = row.level.trim();
    if (level && !isValidSingleWord(level)) return { ok: false, error: "workflows.error.role_field" };

    roles.push({
      name: rname,
      agent,
      model: model || null,
      level: level || null,
    });
  }

  if (!hasMain) return { ok: false, error: "workflows.error.role_name" };
  if (roles.length - 1 > MAX_WORKERS) return { ok: false, error: "workflows.error.max_workers" };

  return {
    ok: true,
    workflow: {
      name,
      roles,
      prompt: draft.prompt,
      default: draft.default,
      builtin: editingBuiltin,
    },
  };
}

/** Maps Core `workflows.*` protocol errors to localized error keys. */
export function classifyWorkflowError(error: unknown): WorkflowErrorKey {
  if (error instanceof Failed) {
    switch (error.failure.kind) {
      case "duplicate":
        return "workflows.error.duplicate";
      case "not_worker":
        return "workflows.error.not_worker";
      case "agent_disabled":
        return "workflows.error.role_agent";
      case "model_disabled":
        return "workflows.error.invalid";
      case "builtin":
        return "workflows.error.builtin";
      case "workflow_not_found":
        return "workflows.error.not_found";
      case "invalid":
      case "bad_request":
        return "workflows.error.invalid";
      default:
        return "workflows.error.failed";
    }
  }
  return "workflows.error.failed";
}
