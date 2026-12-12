import type { Create } from "../protocol/Create";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Machine } from "../protocol/Machine";
import type { MachineSessions } from "../tree/model";

export type CreateErrorKey =
  | "new.error.not_dir"
  | "new.error.dir_busy"
  | "new.error.agent_disabled"
  | "new.error.model_disabled"
  | "new.error.unusable"
  | "new.error.workflow_not_found"
  | "new.error.failed";

const ERROR_KEYS: Partial<Record<ErrorKind, CreateErrorKey>> = {
  not_dir: "new.error.not_dir",
  dir_busy: "new.error.dir_busy",
  agent_disabled: "new.error.agent_disabled",
  model_disabled: "new.error.model_disabled",
  unusable: "new.error.unusable",
  workflow_not_found: "new.error.workflow_not_found",
};

export function onlineMachines(machines: readonly MachineSessions[]): Machine[] {
  return machines.filter((m) => m.machine.online).map((m) => m.machine);
}

/** Resolves the selected machine against online machines, falling back to the first online one. */
export function pickMachine(machines: readonly MachineSessions[], current: string | null): Machine | null {
  const online = onlineMachines(machines);
  if (!online.length) return null;
  if (current) {
    const found = online.find((m) => m.id === current);
    if (found) return found;
  }
  return online[0];
}

/** Distinct directories previously used on `machineId`, most recently active first. */
export function usedDirectories(machines: readonly MachineSessions[], machineId: string | null): string[] {
  if (!machineId) return [];
  const entry = machines.find((m) => m.machine.id === machineId);
  if (!entry) return [];
  const sorted = [...entry.sessions].sort((a, b) => b.active - a.active || b.created - a.created || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of sorted) {
    const dir = s.dir;
    if (dir.trim().length === 0 || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

export type CreateError = {
  field: "dir" | "form";
  key?: CreateErrorKey;
  raw?: string;
};

export function createErrorKey(kind: ErrorKind | null | undefined): CreateErrorKey {
  return (kind && ERROR_KEYS[kind]) || "new.error.failed";
}

/** Classifies a `session.create` failure into a directory-level or form-level message; login errors keep the agent's verbatim text. */
export function classifyCreateError(kind: ErrorKind | null | undefined, message?: string | null): CreateError {
  if (kind === "not_dir" || kind === "dir_busy") {
    return { field: "dir", key: createErrorKey(kind) };
  }
  if (kind === "needs_login" && message?.trim()) {
    return { field: "form", raw: message.trim() };
  }
  return { field: "form", key: createErrorKey(kind) };
}

/** Shared-element key pairing a sidebar row title with the conversation header title. */
export function titleShareId(machine: string, session: string, thread: string): string {
  return `title:${machine}:${session}:${thread}`;
}

/** Shared-element key pairing a Worker header's back button with the main session header title. */
export function backShareId(machine: string, session: string): string {
  return `title-back:${machine}:${session}`;
}

/** Builds a `session.create` payload preserving both directory and message whitespace; null when required fields are blank. */
export function createRequest(params: {
  dir: string;
  text: string;
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  workflow: string | null;
}): Create | null {
  const dir = params.dir;
  if (dir.trim().length === 0 || params.text.trim().length === 0) return null;
  if (params.swarm) {
    if (!params.workflow) return null;
    return { dir, workflow: params.workflow, text: params.text, goal: params.goal };
  }
  if (!params.agent) return null;
  return { dir, agent: params.agent, model: params.model, text: params.text, goal: params.goal };
}
