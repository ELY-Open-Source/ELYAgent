import type { IconGlyph } from "ely/ui";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";

export type ToolKind = NonNullable<Tool["kind"]>;

/** One block of the flow; `key` stays the same as events stream into it. */
export type Block =
  | { type: "user"; key: string; text: string }
  | { type: "text"; key: string; text: string; from: number; to: number }
  | { type: "tool"; key: string; tool: Tool }
  | { type: "consult"; key: string; role: string; ms: number };

export type StuckKey = "flow.stuck.no_progress" | "flow.stuck.goal_limit" | "flow.stuck.needs_login" | "flow.stuck.mode_lost" | "flow.stuck.failed";
/** Why a stuck session stopped: a copy key, and the raw detail when the key alone does not say it. */
export type Stuck = { key: StuckKey; detail: string | null };
export type Took = { key: "time.seconds"; values: { s: number } } | { key: "time.minutes"; values: { m: number; s: number } };

/** The message the Continue button sends, the same one Goal sends on its own. */
export const CONTINUE = "Continue";

const STUCK: Partial<Record<ErrorKind, StuckKey>> = {
  no_progress: "flow.stuck.no_progress",
  goal_limit: "flow.stuck.goal_limit",
  needs_login: "flow.stuck.needs_login",
  mode_lost: "flow.stuck.mode_lost",
};

function appendEvents(out: Block[], tools: Map<string, number>, joining: boolean, events: readonly ThreadEvent[], start: number): boolean {
  for (let i = start; i < events.length; i++) {
    const event = events[i];
    switch (event.type) {
      case "user":
        out.push({ type: "user", key: `user:${event.seq}`, text: event.text });
        joining = false;
        break;
      case "text": {
        const last = out[out.length - 1];
        if (joining && last?.type === "text") out[out.length - 1] = { ...last, text: last.text + event.text, to: event.seq };
        else out.push({ type: "text", key: `text:${event.seq}`, text: event.text, from: event.seq, to: event.seq });
        joining = true;
        break;
      }
      case "tool": {
        const { seq: _seq, at: _at, type: _type, ...update } = event;
        const at = tools.get(update.id);
        if (at === undefined) {
          tools.set(update.id, out.length);
          out.push({ type: "tool", key: `tool:${update.id}`, tool: update });
        } else {
          out[at] = { ...(out[at] as Extract<Block, { type: "tool" }>), tool: merge((out[at] as Extract<Block, { type: "tool" }>).tool, update) };
        }
        joining = false;
        break;
      }
      case "consult":
        out.push({ type: "consult", key: `consult:${event.seq}`, role: event.role, ms: event.ms });
        joining = false;
        break;
      default:
        joining = false;
    }
  }
  return joining;
}

/** Turns events into blocks: text chunks of one reply join, updates of a tool call merge into the call; status and error events show no block. */
export function blocks(events: readonly ThreadEvent[]): Block[] {
  const out: Block[] = [];
  appendEvents(out, new Map(), false, events, 0);
  return out;
}

function samePrefix(prev: readonly ThreadEvent[], next: readonly ThreadEvent[]): boolean {
  if (next.length < prev.length) return false;
  for (let i = 0; i < prev.length; i++) if (next[i] !== prev[i]) return false;
  return true;
}

/** Incremental block builder that keeps earlier block references intact when new events append at the end. */
export class BlockCache {
  private prev: readonly ThreadEvent[] = [];
  private out: Block[] = [];
  private tools = new Map<string, number>();
  private joining = false;

  update(events: readonly ThreadEvent[]): Block[] {
    if (events === this.prev) return this.out;
    const n = this.prev.length;
    if (n > 0 && samePrefix(this.prev, events)) {
      if (events.length === n) {
        this.prev = events;
        return this.out;
      }
      const next = this.out.slice();
      this.joining = appendEvents(next, this.tools, this.joining, events, n);
      this.prev = events;
      this.out = next;
      return next;
    }
    this.tools.clear();
    const next: Block[] = [];
    this.joining = appendEvents(next, this.tools, false, events, 0);
    this.prev = events;
    this.out = next;
    return next;
  }
}

/** Fields an update leaves out or sends as null are unchanged. */
function merge(tool: Tool, update: Tool): Tool {
  const next: Record<string, unknown> = { ...tool };
  for (const [name, value] of Object.entries(update)) if (value !== undefined && value !== null) next[name] = value;
  return next as Tool;
}

/** The reason of the last error event, read when the session is stuck. */
export function stuckReason(events: readonly ThreadEvent[]): Stuck | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type !== "error") continue;
    if (event.kind === "needs_login") return { key: "flow.stuck.needs_login", detail: event.message || null };
    const key = event.kind ? STUCK[event.kind] : undefined;
    return key ? { key, detail: null } : { key: "flow.stuck.failed", detail: event.message };
  }
  return null;
}

/** A consult's duration as a copy key and its values: seconds under a minute, else minutes and seconds. */
export function duration(ms: number): Took {
  const total = Math.round(ms / 1000);
  if (total < 60) return { key: "time.seconds", values: { s: total } };
  return { key: "time.minutes", values: { m: Math.floor(total / 60), s: total % 60 } };
}

const TOOL_GLYPH: Record<ToolKind, IconGlyph> = {
  read: "file",
  edit: "edit",
  delete: "trash",
  move: "arrowRight",
  search: "search",
  execute: "command",
  think: "flash",
  fetch: "link",
  switch_mode: "loop",
  other: "grid",
};

/** Maps a tool kind to its 16 px Orthographic icon glyph. */
export function toolGlyph(kind: Tool["kind"]): IconGlyph {
  return TOOL_GLYPH[kind ?? "other"] ?? "grid";
}

function firstLine(text: string): string | null {
  for (const line of text.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function inputDescription(input: Tool["input"]): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const desc = (input as Record<string, unknown>).description;
  return typeof desc === "string" ? firstLine(desc) : null;
}

/** Single-line tool label: preserves clean one-line titles, prefers `input.description` over multi-line titles, then first non-empty line, else `fallback`. */
export function toolTitle(tool: Tool, fallback: string): string {
  const raw = tool.title ?? "";
  if (!/[\r\n]/.test(raw)) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return inputDescription(tool.input) ?? firstLine(raw) ?? fallback;
}

/** A tool's input or output as text: strings as they are, anything else as indented JSON. */
export function shown(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/** A diff side's lines, each after its mark; none for a side that is absent or empty. */
function marked(mark: string, text: string | null | undefined): string[] {
  return text ? text.split("\n").map((line) => `${mark} ${line}`) : [];
}

/** The text a tool call's content blocks carry (ACP `content` blocks, and `diff` blocks as the path, then removed and added lines); others as JSON. */
export function contentText(content: readonly unknown[]): string {
  return content
    .map((block) => {
      const b = block as { type?: string; content?: { type?: string; text?: string }; path?: string; oldText?: string | null; newText?: string };
      if (b.type === "content" && b.content?.type === "text" && typeof b.content.text === "string") return b.content.text;
      if (b.type === "diff" && typeof b.path === "string") return [b.path, ...marked("-", b.oldText), ...marked("+", b.newText)].join("\n");
      return shown(block);
    })
    .join("\n");
}
