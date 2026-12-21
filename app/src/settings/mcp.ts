import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { McpEntry } from "../protocol/McpEntry";
import type { McpServer } from "../protocol/McpServer";
import type { McpServers } from "../protocol/McpServers";
import { trimSpace } from "./workflows";

export type McpErrorKey = "mcp.error.json" | "mcp.error.shape" | "mcp.error.name" | "mcp.error.duplicate" | "mcp.error.not_found" | "mcp.error.changed" | "mcp.error.failed";
/** A form or page error: the key, the name it names, and Core's own text when it has one. */
export type McpProblem = { key: McpErrorKey; name?: string; detail?: string };

/** What the editor edits: a new server, or the saved one named `previous`. */
export type McpDraft = { previous: string | null; name: string; json: string };

/** The name of Ely's own server: Core saves a server of that name but never hands it over. */
export const OWN = "ely";

/** The text Core shows in place of a saved literal in `env` and `headers`. */
export const MASK = "••••••";
const KINDS = new Set(["stdio", "http", "sse"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown) => typeof v === "string";
const isTextMap = (v: unknown) => isObject(v) && Object.values(v).every(isText);
const CHECKS: Record<string, (v: unknown) => boolean> = {
  type: (v) => v === null || (isText(v) && KINDS.has(v as string)),
  command: (v) => v === null || isText(v),
  args: (v) => Array.isArray(v) && v.every(isText),
  env: isTextMap,
  url: (v) => v === null || isText(v),
  headers: isTextMap,
  disabled: (v) => typeof v === "boolean",
};

/** Whether each server field of `v` has its type and no key is `__proto__`; fields Ely does not read pass as they are and Core checks the rest. */
function isServer(v: unknown): v is McpServer {
  return isObject(v) && Object.entries(v).every(([k, x]) => k !== "__proto__" && (!Object.hasOwn(CHECKS, k) || CHECKS[k](x)));
}

/** Whether every string in `v`, keys included, is valid UTF-16, which Core's JSON reader needs. */
function wellFormed(v: unknown): boolean {
  if (typeof v === "string") return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v);
  if (Array.isArray(v)) return v.every(wellFormed);
  return !isObject(v) || Object.entries(v).every(([k, x]) => wellFormed(k) && wellFormed(x));
}

/** Whether Core takes `name`: non-empty, without surrounding spaces or control characters. */
export function isServerName(name: string): boolean {
  return name.length > 0 && trimSpace(name) === name && !/\p{Cc}/u.test(name);
}

/** The servers the editor adds: one server under the draft's name, or every server of a pasted `mcpServers` object (`bulk`). */
function parseDraft(draft: McpDraft): { ok: true; bulk: boolean; servers: [string, McpServer][] } | { ok: false; error: McpProblem } {
  let value: unknown;
  try {
    value = JSON.parse(draft.json);
  } catch (e) {
    return { ok: false, error: { key: "mcp.error.json", detail: e instanceof Error ? e.message : String(e) } };
  }
  if (!wellFormed(value) || !wellFormed(draft.name)) return { ok: false, error: { key: "mcp.error.json" } };
  if (isObject(value) && Object.hasOwn(value, "mcpServers")) {
    const all = value.mcpServers;
    if (Object.keys(value).length !== 1 || !isObject(all) || Object.keys(all).length === 0 || !Object.values(all).every(isServer)) return { ok: false, error: { key: "mcp.error.shape" } };
    const bad = Object.keys(all).find((n) => !isServerName(n));
    if (bad !== undefined) return { ok: false, error: { key: "mcp.error.name", name: bad } };
    return { ok: true, bulk: true, servers: Object.entries(all as Record<string, McpServer>) };
  }
  if (!isServer(value) || Object.hasOwn(value, "disabled")) return { ok: false, error: { key: "mcp.error.shape" } };
  if (!isServerName(draft.name)) return { ok: false, error: { key: "mcp.error.name" } };
  return { ok: true, bulk: false, servers: [[draft.name, value]] };
}

/** The whole `mcp.json` after the draft: a pasted `mcpServers` only adds at the end, switches as written; one server, which has no switch of its own, replaces the edited one in its place and keeps its switch; a name another server holds is refused. */
export function applyDraft(saved: readonly McpEntry[], draft: McpDraft): { ok: true; servers: McpServers; names: string[] } | { ok: false; error: McpProblem } {
  const parsed = parseDraft(draft);
  if (!parsed.ok) return parsed;
  const others = parsed.bulk ? saved : saved.filter((e) => e.name !== draft.previous);
  const taken = parsed.servers.find(([n]) => others.some((e) => e.name === n));
  if (taken) return { ok: false, error: { key: "mcp.error.duplicate", name: taken[0] } };
  const was = !parsed.bulk && saved.find((e) => e.name === draft.previous)?.server.disabled === true;
  const added = parsed.servers.map(([n, s]): [string, McpServer] => [n, was ? { ...s, disabled: true } : s]);
  const pairs = saved.map((e): [string, McpServer] => [e.name, e.server]);
  const at = parsed.bulk ? -1 : pairs.findIndex(([n]) => n === draft.previous);
  const all = at < 0 ? [...pairs, ...added] : [...pairs.slice(0, at), ...added, ...pairs.slice(at + 1)];
  return { ok: true, servers: toServers(all), names: added.map(([n]) => n) };
}

/** `mcp.json` from name and server pairs. */
function toServers(pairs: readonly (readonly [string, McpServer])[]): McpServers {
  return { mcpServers: Object.fromEntries(pairs.map(([n, s]) => [n, s])) };
}

/** The whole `mcp.json` with `name`'s switch set. */
export function withEnabled(saved: readonly McpEntry[], name: string, on: boolean): McpServers {
  return toServers(saved.map((e): [string, McpServer] => [e.name, e.name !== name ? e.server : withoutDisabled(e.server, on)]));
}

function withoutDisabled(server: McpServer, on: boolean): McpServer {
  const { disabled: _, ...rest } = server;
  return on ? rest : { ...rest, disabled: true };
}

/** The whole `mcp.json` without `name`. */
export function without(saved: readonly McpEntry[], name: string): McpServers {
  return toServers(saved.filter((e) => e.name !== name).map((e): [string, McpServer] => [e.name, e.server]));
}

/** The editor text of a saved server: its fields without the switch, masks kept. */
export function serverJson(server: McpServer): string {
  const { disabled: _, ...rest } = server;
  return JSON.stringify(rest, null, 2);
}

/** What a row shows under the name: the command with its arguments, or the address. */
export function serverTarget(server: McpServer): string {
  if (server.type === "http" || server.type === "sse") return server.url ?? "";
  return [server.command ?? "", ...(server.args ?? [])].join(" ");
}

/** Whether two servers are the same, field order aside. */
export function sameServer(a: McpServer | undefined, b: McpServer | null): boolean {
  const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  return a !== undefined && b !== null && JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** The agents a session can start with (as `agentChoices`), by name, known not to take `server`'s transport; an agent whose transports are unknown is not named. */
export function unsupportedBy(server: McpServer, agents: readonly AgentInfo[]): string[] {
  const kind = server.type ?? "stdio";
  if (kind === "stdio") return [];
  return agents.filter((a) => a.found && a.enabled.on && a.fit !== "unusable" && a.caps?.[kind] === false).map((a) => a.decl.name);
}

/** A failed MCP call as the page shows it, Core's text kept. */
export function mcpProblem(error: unknown): McpProblem {
  if (error instanceof Failed) {
    if (error.failure.kind === "mcp_not_found") return { key: "mcp.error.not_found", detail: error.failure.message };
    if (error.failure.kind === "mcp_changed") return { key: "mcp.error.changed" };
    return { key: "mcp.error.failed", detail: error.failure.message };
  }
  return { key: "mcp.error.failed", detail: String(error) };
}
