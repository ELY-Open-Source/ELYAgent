import { modelName } from "../composer/model";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog } from "../protocol/Catalog";
import type { Decl } from "../protocol/Decl";
import type { Params } from "../protocol/Params";
import type { Terminal } from "../protocol/Terminal";
import { trimSpace } from "./workflows";

export type AgentErrorKey =
  | "agents.error.duplicate"
  | "agents.error.invalid"
  | "agents.error.not_installed"
  | "agents.error.unusable"
  | "agents.error.needs_login"
  | "agents.error.failed";

export type AgentErrorDisplay = {
  key: AgentErrorKey;
  /** Verbatim agent/Core message preserved for login-required errors per PRD A13. */
  raw: string | null;
};

export type ModelRow = {
  id: string;
  name: string;
  enabled: boolean;
  manual: boolean;
};

export type CustomAgentDraft = {
  id: string;
  name: string;
  detect: string;
  command: string;
  mainMode: string;
  mainArgs: string;
  workerMode: string;
  workerArgs: string;
};

export const EMPTY_CUSTOM_DRAFT: CustomAgentDraft = {
  id: "",
  name: "",
  detect: "",
  command: "",
  mainMode: "",
  mainArgs: "",
  workerMode: "",
  workerArgs: "",
};

const WORD = /^[\x21-\x7e]+$/;
const ID_RE = /^[a-z0-9-]+$/;
/** The reserved words of POSIX sh, bash and zsh. */
const RESERVED = new Set(["case", "do", "done", "elif", "else", "esac", "fi", "for", "if", "in", "then", "until", "while", "function", "select", "time", "coproc", "repeat", "foreach", "end", "nocorrect", "noglob"]);

/** Splits a command or args string into tokens, supporting single and double quotes; returns null on an unclosed quote. */
export function splitArgs(raw: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(cur);
  return tokens;
}

/** Validates and builds a custom ACP agent declaration matching Core's `check_decl` rules; returns null when invalid. */
export function buildCustomDecl(draft: CustomAgentDraft): Decl | null {
  const id = draft.id.trim();
  const name = trimSpace(draft.name);
  const detect = draft.detect.trim();
  if (!ID_RE.test(id) || !name || !WORD.test(detect)) return null;

  const command = splitArgs(draft.command);
  if (!command || command.length === 0 || !WORD.test(command[0]) || command.some((a) => a.length === 0)) return null;

  const main = buildParams(draft.mainMode, draft.mainArgs);
  if (main === null) return null;
  const worker = buildParams(draft.workerMode, draft.workerArgs);
  if (worker === null) return null;

  const decl: Decl = { id, name, detect, command };
  if (main) decl.main = main;
  if (worker) decl.worker = worker;
  return decl;
}

function buildParams(rawMode: string, rawArgs: string): Params | undefined | null {
  const mode = rawMode.trim();
  if (mode && !WORD.test(mode)) return null;
  const args = splitArgs(rawArgs);
  if (args === null || args.some((a) => a.length === 0)) return null;
  if (!mode && args.length === 0) return undefined;
  const params: Params = {};
  if (mode) params.mode = mode;
  if (args.length > 0) params.args = args;
  return params;
}

/** The POSIX shell command a terminal login runs: its env, the agent command, then its args; null when an env key is not a shell variable name. A part that is empty, holds a shell character or `=`, or is a reserved word is single-quoted. */
export function loginCommand(decl: Decl, terminal: Terminal): string | null {
  const bad = Object.keys(terminal.env).filter((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  if (bad.length > 0) {
    console.error(`terminal sign-in of ${decl.id} not shown: env keys ${JSON.stringify(bad)} are not shell variable names`);
    return null;
  }
  const quote = (s: string) => (/^[A-Za-z0-9_@%+:,./-]+$/.test(s) && !RESERVED.has(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
  const env = Object.entries(terminal.env).map(([k, v]) => `${k}=${quote(v)}`);
  return [...env, ...[...decl.command, ...terminal.args].map(quote)].join(" ");
}

export function isValidModelId(raw: string): boolean {
  return WORD.test(raw.trim());
}

/** The first x.y.z of what the CLI printed, or all of it when it has none; `full` is the whole output when `text` leaves some out. */
export function formatVersion(info: AgentInfo): { key: "agents.not_installed" | "agents.version.unknown" | null; text: string | null; full: string | null } {
  if (!info.found) return { key: "agents.not_installed", text: null, full: null };
  if (!("Ok" in info.found.version)) return { key: "agents.version.unknown", text: null, full: null };
  const raw = info.found.version.Ok;
  const text = /\d+\.\d+\.\d+/.exec(raw)?.[0] ?? raw;
  return { key: null, text, full: text === raw ? null : raw };
}

export function canEnableAgent(info: AgentInfo): boolean {
  return info.found !== null && !info.checking && info.fit !== "unusable";
}

/** Merges ACP catalog models, manually added model IDs, and already-enabled model IDs without duplicates. */
export function agentModels(info: AgentInfo, catalog: Catalog | null | undefined): ModelRow[] {
  const enabledSet = new Set(info.enabled.models);
  const manualSet = new Set(info.enabled.manual);
  const seen = new Set<string>();
  const rows: ModelRow[] = [];

  for (const choice of catalog?.models ?? []) {
    if (seen.has(choice.id)) continue;
    seen.add(choice.id);
    rows.push({ id: choice.id, name: modelName(catalog, choice.id), enabled: enabledSet.has(choice.id), manual: manualSet.has(choice.id) });
  }
  for (const id of info.enabled.manual) {
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, name: id, enabled: enabledSet.has(id), manual: true });
  }
  for (const id of info.enabled.models) {
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push({ id, name: id, enabled: true, manual: false });
  }
  return rows;
}

export function classifyAgentError(err: unknown): AgentErrorDisplay {
  if (err instanceof Failed) {
    switch (err.failure.kind) {
      case "duplicate":
        return { key: "agents.error.duplicate", raw: null };
      case "invalid":
        return { key: "agents.error.invalid", raw: null };
      case "not_installed":
        return { key: "agents.error.not_installed", raw: null };
      case "unusable":
        return { key: "agents.error.unusable", raw: null };
      case "needs_login": {
        const raw = err.failure.message.trim();
        return { key: "agents.error.needs_login", raw: raw.length > 0 ? raw : null };
      }
      default:
        return { key: "agents.error.failed", raw: null };
    }
  }
  return { key: "agents.error.failed", raw: null };
}
