import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Role } from "../protocol/Role";
import type { Workflow } from "../protocol/Workflow";

export const BUILTIN_WORKFLOW = "ely";
/** Older workflow files name the session's own agent `main`; the composer picks it now, so the editor leaves it out. */
export const MAIN_ROLE = "main";
export const MAX_WORKERS = 8;
/** Sentinel value for the "Default" model option; Core rejects "-" as a real model name so it never collides. */
export const DEFAULT_MODEL_VALUE = "-";

const WORD_RE = /^[a-z0-9-]+$/;

export type RoleDraft = {
  key: number;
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
  return text.length > 0 && text.length <= 249 && WORD_RE.test(text);
}

export function isValidWorkflowName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && isValidWord(name);
}

/** Trims Unicode White_Space as Rust's `str::trim` does, so the page reads a field as Core does. */
export const trimSpace = (text: string) => text.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

/** Core's single-word rule: not empty, not `-`, and no Unicode White_Space (Rust's `char::is_whitespace`, unlike JS `\s`). */
export function isValidSingleWord(text: string): boolean {
  return text.length > 0 && text !== "-" && !/\p{White_Space}/u.test(text);
}

/** Agents selectable for a Worker role: enabled and passed the self-check for Worker use. */
export function selectableAgents(agents: readonly AgentInfo[]): AgentInfo[] {
  return agents.filter((a) => a.enabled.on && a.fit === "worker");
}

const workers = (roles: readonly Role[]) => roles.filter((r) => r.name !== MAIN_ROLE);

/** Models selectable for an agent in the workflow editor: only enabled single-word models valid in Core workflow format. */
export function selectableModels(agents: readonly AgentInfo[], agentId: string): string[] {
  const info = agents.find((a) => a.decl.id === agentId && a.enabled.on);
  return info ? info.enabled.models.filter(isValidSingleWord) : [];
}

/** Converts a saved workflow into an editable draft of its Worker roles with stable role keys. */
export function toDraft(workflow: Workflow, nextKey: () => number): WorkflowDraft {
  return {
    mode: "saved",
    previous: workflow.name,
    builtin: workflow.builtin,
    default: workflow.default,
    name: workflow.name,
    roles: workers(workflow.roles).map((r) => ({
      key: nextKey(),
      name: r.name,
      agent: r.agent,
      model: r.model ?? "",
      level: r.level ?? "",
    })),
    prompt: workflow.prompt,
  };
}

/** Creates a blank new workflow draft with no Worker roles yet. */
export function newWorkflowDraft(): WorkflowDraft {
  return {
    mode: "new",
    previous: null,
    builtin: false,
    default: false,
    name: "",
    roles: [],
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
  const workerIds = new Set(selectableAgents(agents).map((a) => a.decl.id));
  return {
    mode: "new",
    previous: null,
    builtin: false,
    default: false,
    name: nextCopyName(source.name, existing),
    roles: workers(source.roles).map((r) => {
      const agent = workerIds.has(r.agent) ? r.agent : "";
      const models = agent ? selectableModels(agents, agent) : [];
      const model = r.model && models.includes(r.model) ? r.model : "";
      return {
        key: nextKey(),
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
  if (trimSpace(draft.name) !== saved.name) return true;
  if (draft.prompt !== saved.prompt) return true;
  const savedOrdered = workers(saved.roles);
  if (draft.roles.length !== savedOrdered.length) return true;
  for (let i = 0; i < draft.roles.length; i++) {
    const a = draft.roles[i];
    const b = savedOrdered[i];
    if (trimSpace(a.name) !== b.name) return true;
    if (trimSpace(a.agent) !== b.agent) return true;
    if ((trimSpace(a.model) || null) !== (b.model ?? null)) return true;
    if ((trimSpace(a.level) || null) !== (b.level ?? null)) return true;
  }
  return false;
}

/** Validates a draft against Core's workflow rules and currently enabled agents/models. */
export function buildWorkflow(
  draft: WorkflowDraft,
  agents: readonly AgentInfo[],
): { ok: true; workflow: Workflow } | { ok: false; error: WorkflowErrorKey } {
  const name = trimSpace(draft.name);
  if (!isValidWorkflowName(name)) return { ok: false, error: "workflows.error.name" };
  const editingBuiltin = draft.mode === "saved" && draft.builtin && draft.previous === BUILTIN_WORKFLOW;
  if (name === BUILTIN_WORKFLOW && !editingBuiltin) return { ok: false, error: "workflows.error.builtin" };

  const workerIds = new Set(selectableAgents(agents).map((a) => a.decl.id));
  const byId = new Map(agents.map((a) => [a.decl.id, a]));
  const seen = new Set<string>();
  const roles: Role[] = [];

  for (const row of draft.roles) {
    const rname = trimSpace(row.name);
    if (!isValidWord(rname) || seen.has(rname) || rname === MAIN_ROLE) return { ok: false, error: "workflows.error.role_name" };
    seen.add(rname);

    const agent = trimSpace(row.agent);
    if (!agent) return { ok: false, error: "workflows.error.role_agent" };
    if (!isValidSingleWord(agent)) return { ok: false, error: "workflows.error.role_field" };
    if (!workerIds.has(agent)) {
      const info = byId.get(agent);
      if (info && info.enabled.on && info.fit !== "worker") {
        return { ok: false, error: "workflows.error.not_worker" };
      }
      return { ok: false, error: "workflows.error.role_agent" };
    }

    const model = trimSpace(row.model);
    if (model) {
      if (!isValidSingleWord(model)) return { ok: false, error: "workflows.error.role_field" };
      if (!selectableModels(agents, agent).includes(model)) {
        return { ok: false, error: "workflows.error.invalid" };
      }
    }

    const level = trimSpace(row.level);
    if (level && !isValidSingleWord(level)) return { ok: false, error: "workflows.error.role_field" };

    roles.push({
      name: rname,
      agent,
      model: model || null,
      level: level || null,
    });
  }

  if (roles.length > MAX_WORKERS) return { ok: false, error: "workflows.error.max_workers" };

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
