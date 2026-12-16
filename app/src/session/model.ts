import type { Attach } from "../protocol/Attach";
import type { Create } from "../protocol/Create";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Machine } from "../protocol/Machine";
import type { Permission } from "../protocol/Permission";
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

/** An absolute path from a Unix machine starts with `/` and splits only at `/`, as `\` may be part of a name there; a Windows path splits at either. */
const unix = (path: string) => path.startsWith("/");
const trimEnd = (path: string) => path.replace(unix(path) ? /\/+$/ : /[\\/]+$/, "");
const lastSeparator = (path: string) => (unix(path) ? path.lastIndexOf("/") : Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")));

/** The last part of a folder path; a drive root keeps its colon (`C:`) and `/` stays `/`. */
export function folderName(path: string): string {
  const trimmed = trimEnd(path);
  if (trimmed === "") return path;
  return trimmed.slice(lastSeparator(trimmed) + 1);
}

/** What a folder button or row shows: its name, or `parent/name` when another of `among` has the same name (A42). */
export function folderLabel(path: string, among: readonly string[]): string {
  const name = folderName(path);
  if (!among.some((p) => p !== path && folderName(p) === name)) return name;
  const trimmed = trimEnd(path);
  return `${folderName(trimmed.slice(0, lastSeparator(trimmed)))}/${name}`;
}

export type DirsErrorKey = "new.dir.error.not_dir" | "new.dir.error.io" | "new.dir.error.too_large" | "new.dir.error.failed";

/** The copy for a failed `dirs.list`: not a folder, unreadable, a reply over the frame cap, anything else. */
export function dirsErrorKey(kind: ErrorKind | null): DirsErrorKey {
  if (kind === "not_dir" || kind === "io" || kind === "too_large") return `new.dir.error.${kind}`;
  return "new.dir.error.failed";
}

/** What a failed `session.create` says: copy by error kind, or a login error in the agent's own words. */
export type CreateError = { key: CreateErrorKey } | { raw: string };

export function createErrorKey(kind: ErrorKind | null | undefined): CreateErrorKey {
  return (kind && ERROR_KEYS[kind]) || "new.error.failed";
}

/** Classifies a `session.create` failure; login errors keep the agent's verbatim text. */
export function classifyCreateError(kind: ErrorKind | null | undefined, message?: string | null): CreateError {
  if (kind === "needs_login" && message?.trim()) return { raw: message.trim() };
  return { key: createErrorKey(kind) };
}

/** Builds a `session.create` payload preserving both directory and message whitespace; null when required fields are blank. */
export function createRequest(params: {
  dir: string;
  text: string;
  attach?: Attach[];
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  level?: string | null;
  workflow: string | null;
  permission?: Permission;
}): Create | null {
  const dir = params.dir;
  if (dir.trim().length === 0 || params.text.trim().length === 0) return null;
  if (params.swarm) {
    if (!params.workflow) return null;
    const req: Create = { dir, workflow: params.workflow, text: params.text, goal: params.goal };
    if (params.attach?.length) req.attach = params.attach;
    if (params.permission && params.permission !== "auto") req.permission = params.permission;
    return req;
  }
  if (!params.agent) return null;
  const req: Create = { dir, agent: params.agent, model: params.model, text: params.text, goal: params.goal };
  if (params.level) req.level = params.level;
  if (params.attach?.length) req.attach = params.attach;
  if (params.permission && params.permission !== "auto") req.permission = params.permission;
  return req;
}
