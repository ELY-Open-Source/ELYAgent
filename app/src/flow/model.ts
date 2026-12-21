import type { IconGlyph } from "ely/ui";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";

export type ToolKind = NonNullable<Tool["kind"]>;

/** One block of the flow; `key` stays the same as events stream into it, `first`/`last` (`from`/`to` for text) are the seqs of its first and latest events, `end` the latter's time and a tool's `start` the former's. */
export type Block =
  | { type: "user"; key: string; text: string; at: number; turn: number | null }
  | { type: "retry"; key: string; at: number; turn: number }
  | { type: "text"; key: string; text: string; from: number; to: number; end: number }
  | { type: "thought"; key: string; text: string; first: number; last: number; end: number }
  | { type: "tool"; key: string; tool: Tool; first: number; last: number; start: number; end: number }
  | { type: "consult"; key: string; role: string; ms: number; first: number; last: number; end: number }
  | { type: "plan"; key: string; steps: readonly Step[]; first: number; last: number }
  | { type: "done"; key: string; last: number }
  | { type: "error"; key: string; last: number; reason: Reason };

/** A turn's work: its tool calls, thoughts, consults and the text between them, spanning seqs `first` to `last`; `start` is the time of its user message, null while that message is not loaded; `answered` when a reply follows it and no error ended the turn. */
export type Work = { type: "work"; key: string; items: readonly Done[]; first: number; last: number; start: number | null; end: number; answered: boolean };
/** What a turn's work holds. */
export type Done = Extract<Block, { type: "text" | "thought" | "tool" | "consult" }>;
/** Where a finished turn's file changes show, keyed by `turn`, the number Core gave it, so an older page loading above keeps the row; `settled` once a later turn shows agent output, which comes only after the next turn's checkpoint. */
export type Changes = { type: "changes"; key: string; turn: number; settled: boolean };
/** A row of the flow: a user message, a turn's start without one (a Goal retry, or the head of a page), a turn's work, its plan, a reply, an error, Goal done, or the turn's file changes. */
export type Row = Extract<Block, { type: "user" | "retry" | "text" | "plan" | "done" | "error" }> | Work | Changes;

export type StuckKey = "flow.stuck.no_progress" | "flow.stuck.goal_limit" | "flow.stuck.needs_login" | "flow.stuck.mode_lost" | "flow.stuck.failed";
/** Why a stuck session stopped: a copy key, and the raw detail when the key alone does not say it. */
export type Stuck = { key: StuckKey; detail: string | null };
/** What an error row says: a stuck reason's copy, or the generic one with the raw detail. */
export type Reason = { key: StuckKey | "flow.error.failed"; detail: string | null };
export type Took = { key: "time.seconds"; values: { s: number } } | { key: "time.minutes"; values: { m: number; s: number } };

/** The message the Continue button sends, the same one Goal sends on its own. */
export const CONTINUE = "Continue";

const STUCK: Partial<Record<ErrorKind, StuckKey>> = {
  no_progress: "flow.stuck.no_progress",
  goal_limit: "flow.stuck.goal_limit",
  needs_login: "flow.stuck.needs_login",
  mode_lost: "flow.stuck.mode_lost",
};

/** The kind of chunk the last block is still taking: text or thought chunks in a row join. */
type Joining = "text" | "thought" | null;

/** What appending carries between events: the current turn's tool calls by id, the chunk kind being joined, and the turn's number. */
type State = { tools: Map<string, number>; joining: Joining; turn: number | null };
const begin = (): State => ({ tools: new Map(), joining: null, turn: null });

function appendEvents(out: Block[], state: State, events: readonly ThreadEvent[], start: number): void {
  const tools = state.tools;
  let joining = state.joining;
  for (let i = start; i < events.length; i++) {
    const event = events[i];
    switch (event.type) {
      case "user":
        out.push({ type: "user", key: `user:${event.seq}`, text: event.text, at: event.at, turn: event.turn ?? null });
        tools.clear();
        state.turn = event.turn ?? null;
        joining = null;
        break;
      case "text": {
        const last = out[out.length - 1];
        if (joining === "text" && last?.type === "text") out[out.length - 1] = { ...last, text: last.text + event.text, to: event.seq, end: event.at };
        else out.push({ type: "text", key: `text:${event.seq}`, text: event.text, from: event.seq, to: event.seq, end: event.at });
        joining = "text";
        break;
      }
      case "thought": {
        const last = out[out.length - 1];
        if (joining === "thought" && last?.type === "thought") out[out.length - 1] = { ...last, text: last.text + event.text, last: event.seq, end: event.at };
        else out.push({ type: "thought", key: `thought:${event.seq}`, text: event.text, first: event.seq, last: event.seq, end: event.at });
        joining = "thought";
        break;
      }
      case "tool": {
        const { seq: _seq, at: _at, type: _type, ...update } = event;
        const at = tools.get(update.id);
        if (at === undefined) {
          tools.set(update.id, out.length);
          out.push({ type: "tool", key: `tool:${event.seq}`, tool: update, first: event.seq, last: event.seq, start: event.at, end: event.at });
        } else {
          const was = out[at] as Extract<Block, { type: "tool" }>;
          out[at] = { ...was, tool: merge(was.tool, update), last: event.seq, end: Math.max(was.end, event.at) };
        }
        joining = null;
        break;
      }
      case "consult":
        out.push({ type: "consult", key: `consult:${event.seq}`, role: event.role, ms: event.ms, first: event.seq, last: event.seq, end: event.at });
        joining = null;
        break;
      case "plan": {
        let at = out.length - 1;
        while (at >= 0 && out[at].type !== "user" && out[at].type !== "retry" && out[at].type !== "plan") at--;
        const was = out[at];
        if (was?.type === "plan") out[at] = { ...was, steps: event.steps, last: event.seq };
        else out.push({ type: "plan", key: `plan:${event.seq}`, steps: event.steps, first: event.seq, last: event.seq });
        joining = null;
        break;
      }
      case "status":
        if (event.status === "done") out.push({ type: "done", key: `done:${event.seq}`, last: event.seq });
        if (event.status === "running" && event.turn !== undefined && event.turn !== state.turn) {
          state.turn = event.turn;
          out.push({ type: "retry", key: `retry:${event.seq}`, at: event.at, turn: event.turn });
          tools.clear();
        }
        joining = null;
        break;
      case "error":
        out.push({ type: "error", key: `error:${event.seq}`, last: event.seq, reason: reasonOf(event.message, event.kind ?? null, "flow.error.failed") });
        joining = null;
        break;
      default:
        joining = null;
    }
  }
  state.joining = joining;
}

/** Turns events into blocks: text or thought chunks in a row join, updates of a tool call merge into the call and a plan replaces the turn's plan; Goal done shows, and a running status that starts a turn other than the last user message's opens it. */
export function blocks(events: readonly ThreadEvent[]): Block[] {
  const out: Block[] = [];
  appendEvents(out, begin(), events, 0);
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
  private state = begin();

  update(events: readonly ThreadEvent[]): Block[] {
    if (events === this.prev) return this.out;
    const n = this.prev.length;
    if (n > 0 && samePrefix(this.prev, events)) {
      if (events.length === n) {
        this.prev = events;
        return this.out;
      }
      const next = this.out.slice();
      appendEvents(next, this.state, events, n);
      this.prev = events;
      this.out = next;
      return next;
    }
    this.state = begin();
    const next: Block[] = [];
    appendEvents(next, this.state, events, 0);
    this.prev = events;
    this.out = next;
    return next;
  }
}

/** The seq of a block's latest event. */
export const lastSeq = (b: Done): number => (b.type === "text" ? b.to : b.last);
const firstSeq = (b: Done): number => (b.type === "text" ? b.from : b.first);

/** Folds each turn (from a user message or a retry start) into rows: its work of tool calls, thoughts, consults and the text that started before the latest tool call or thought, so a consult that lands after the reply does not take it in; then its plan, the reply, errors and Goal done in order, and its file changes when it has a number and a tool call. Rows equal to `before`'s keep their identity. */
export function rows(list: readonly Block[], before: readonly Row[] = []): Row[] {
  const kept = new Map(before.map((r) => [r.key, r]));
  const out: Row[] = [];
  let i = 0;
  const opens = (b: Block | undefined) => b?.type === "user" || b?.type === "retry";
  const said = list.findLastIndex((b) => b.type === "text" || b.type === "thought" || b.type === "tool" || b.type === "plan");
  while (i < list.length) {
    const head = list[i];
    if (head.type === "user" || head.type === "retry") {
      out.push(head);
      i++;
      continue;
    }
    let stop = i;
    while (stop < list.length && !opens(list[stop])) stop++;
    const turn = list.slice(i, stop);
    let upTo = -1;
    for (const b of turn) if (b.type === "thought" || b.type === "tool") upTo = Math.max(upTo, b.last);
    const items = turn.filter((b): b is Done => (b.type === "thought" || b.type === "tool" || b.type === "consult" || b.type === "text") && (b.type !== "text" || b.from < upTo));
    const opener = list[i - 1];
    if (items.length) {
      const answered = turn.some((b) => b.type === "text" && b.from > upTo && b.text.trim() !== "") && !turn.some((b) => b.type === "error");
      const work: Work = {
        type: "work",
        key: `work:${items[0].key}`,
        items,
        first: Math.min(...items.map(firstSeq)),
        last: Math.max(...items.map(lastSeq)),
        start: opener?.type === "user" || opener?.type === "retry" ? opener.at : null,
        end: Math.max(...items.map((b) => b.end)),
        answered,
      };
      const prev = kept.get(work.key);
      const same = prev?.type === "work" && prev.answered === work.answered && prev.start === work.start && prev.end === work.end && prev.first === work.first && prev.last === work.last && prev.items.length === items.length && prev.items.every((b, k) => b === items[k]);
      out.push(same ? prev : work);
    }
    for (const b of turn) if (b.type === "plan") out.push(b);
    for (const b of turn) if ((b.type === "text" && b.from > upTo) || b.type === "error" || b.type === "done") out.push(b);
    if ((opener?.type === "user" || opener?.type === "retry") && opener.turn !== null && items.some((b) => b.type === "tool")) {
      const key = `changes:${opener.turn}`;
      const settled = said > stop;
      const prev = kept.get(key);
      out.push(prev?.type === "changes" && prev.turn === opener.turn && prev.settled === settled ? prev : { type: "changes", key, turn: opener.turn, settled });
    }
    i = stop;
  }
  return out;
}

/** The order a work row's summary counts its tool calls in. */
const KINDS: readonly ToolKind[] = ["edit", "delete", "move", "execute", "read", "search", "fetch", "think", "switch_mode", "other"];

/** A work row's summary parts as copy keys and counts: tool calls by kind, thoughts, consults, then failed calls. */
export function workCounts(items: readonly Done[]): { key: string; n: number }[] {
  const kinds = new Map<ToolKind, number>();
  let thoughts = 0;
  let consults = 0;
  let failed = 0;
  for (const b of items) {
    if (b.type === "thought") thoughts++;
    if (b.type === "consult") consults++;
    if (b.type !== "tool") continue;
    const kind = b.tool.kind ?? "other";
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    if (b.tool.status === "failed") failed++;
  }
  const out = KINDS.filter((k) => kinds.has(k)).map((k) => ({ key: `flow.work.${k}`, n: kinds.get(k)! }));
  if (thoughts) out.push({ key: "flow.work.thought", n: thoughts });
  if (consults) out.push({ key: "flow.work.consult", n: consults });
  if (failed) out.push({ key: "flow.work.failed", n: failed });
  return out;
}

/** Fields an update leaves out or sends as null are unchanged; a terminal output chunk adds to the ones before it. */
function merge(tool: Tool, update: Tool): Tool {
  const next: Record<string, unknown> = { ...tool };
  for (const [name, value] of Object.entries(update)) if (value !== undefined && value !== null) next[name] = value;
  if (tool.terminal && update.terminal) next.terminal = tool.terminal + update.terminal;
  return next as Tool;
}

/** An error's copy key: its kind's stuck reason, else `generic` with the raw message; a sign-in request keeps the agent's words. */
function reasonOf<K extends string>(message: string, kind: ErrorKind | null, generic: K): { key: StuckKey | K; detail: string | null } {
  if (kind === "needs_login") return { key: "flow.stuck.needs_login", detail: message || null };
  const key = kind ? STUCK[kind] : undefined;
  return key ? { key, detail: null } : { key: generic, detail: message };
}

/** The reason of the last error event and its seq, read when the session is stuck. */
export function stuckReason(events: readonly ThreadEvent[]): (Stuck & { seq: number }) | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "error") return { ...reasonOf(event.message, event.kind ?? null, "flow.stuck.failed"), seq: event.seq };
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

/** Whether the line `toolTitle` shows is the command an execute call runs: the agent's own title is that whole command, and no description stands in for it. */
export function titleIsCommand(tool: Tool): boolean {
  const plain = (text: string | null | undefined) => (text ?? "").replace(/\r\n?/g, "\n").trim();
  const title = plain(tool.title);
  if (tool.kind !== "execute" || title === "" || (/[\r\n]/.test(tool.title!) && inputDescription(tool.input) !== null)) return false;
  const code = /^`[^]+`$/.test(title) ? title.slice(1, -1).replace(/\\`/g, "`") : title;
  return plain(code) === plain(field(tool.input, "command"));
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

/** A shown part of a long text: its head or tail, `CLIP_LINES` lines and `CLIP_CHARS` characters at most; `hidden` counts the lines not shown whole. */
export type Clip = { text: string; hidden: number; from: "head" | "tail" };

export const CLIP_LINES = 200;
export const CLIP_CHARS = 20_000;

const lines = (text: string | null | undefined) => (text ? text.replace(/\r?\n$/, "").split(/\r\n|\n/) : []);

/** Clips `text` to its head, or to its tail where the end matters (a command's errors). */
export function clip(text: string, from: "head" | "tail"): Clip {
  const all = lines(text);
  const order = from === "head" ? all : [...all].reverse();
  const kept: string[] = [];
  let size = 0;
  let whole = 0;
  for (const line of order) {
    if (kept.length === CLIP_LINES || size >= CLIP_CHARS) break;
    const room = CLIP_CHARS - size;
    if (line.length > room) {
      kept.push(from === "head" ? line.slice(0, room).replace(/[\uD800-\uDBFF]$/, "") : line.slice(line.length - room).replace(/^[\uDC00-\uDFFF]/, ""));
      size = CLIP_CHARS;
      break;
    }
    kept.push(line);
    size += line.length + 1;
    whole++;
  }
  if (from === "tail") kept.reverse();
  return { text: kept.join("\n"), hidden: all.length - whole, from };
}

/** A file diff: its two sides as lines, or as marked text past `DIFF_LINES` lines or `DIFF_CELLS` comparison cells, or when its call's diffs together take more (`sides`). */
export type Diff = { path: string; before: string[]; after: string[] } | { path: string; text: Clip };

/** The most cells `DiffViewer`'s line-by-line comparison may take, (before + 1) × (after + 1) at 4 bytes each. */
export const DIFF_CELLS = 1_000_000;

/** The most lines of both sides `DiffViewer` gets: it builds a view per line, and a 100000-line new file blocked the window for about 4 s. */
export const DIFF_LINES = 5000;

/** How an opened tool call shows: a command with its output and exit code, file diffs, a read or search result, or its raw input and output. */
export type ToolView =
  | { type: "command"; command: Clip; output: Clip | null; exit: number | null }
  | { type: "diff"; diffs: Diff[]; output: Clip | null }
  | { type: "result"; path: string | null; text: Clip }
  | { type: "raw"; input: Clip | null; output: Clip | null };

function field(input: Tool["input"], ...names: string[]): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  for (const name of names) {
    const value = (input as Record<string, unknown>)[name];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** A diff as its one changed stretch: lines equal at both ends left out, a hunk header, then the removed and the added lines. */
function hunk(d: Stretch): string {
  const at = (n: number) => (n === 0 ? d.head : d.head + 1);
  return [`@@ -${at(d.gone.length)},${d.gone.length} +${at(d.added.length)},${d.added.length} @@`, ...d.gone.map((l) => `- ${l}`), ...d.added.map((l) => `+ ${l}`)].join("\n");
}

/** The exit code a `rawOutput` of only `{ exit_code }` carries (codex-acp, for a command without a terminal). */
function exitOnly(output: Tool["output"]): number | null {
  if (!output || typeof output !== "object" || Array.isArray(output) || Object.keys(output).length !== 1) return null;
  const code = (output as Record<string, unknown>).exit_code;
  return typeof code === "number" ? code : null;
}

/** A file diff of a tool call: both sides, the stretch between their equal ends (`gone` before, `added` after, from line `head`), and that stretch's lines both sides have (`a`, `b`), the only ones a longest common run can hold. */
type Stretch = { path: string; before: string[]; after: string[]; head: number; gone: string[]; added: string[]; a: string[]; b: string[] };

/** The file diffs among a tool call's content blocks. */
function stretches(tool: Tool): Stretch[] {
  return (tool.content ?? []).flatMap((block) => {
    const d = block as { type?: string; path?: unknown; oldText?: string | null; newText?: unknown };
    if (d.type !== "diff" || typeof d.path !== "string" || typeof d.newText !== "string") return [];
    const [before, after] = [lines(d.oldText), lines(d.newText)];
    let head = 0;
    while (head < before.length && head < after.length && before[head] === after[head]) head++;
    let tail = 0;
    while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    const gone = before.slice(head, before.length - tail);
    const added = after.slice(head, after.length - tail);
    const [inGone, inAdded] = [new Set(gone), new Set(added)];
    return [{ path: d.path, before, after, head, gone, added, a: gone.filter((l) => inAdded.has(l)), b: added.filter((l) => inGone.has(l)) }];
  });
}

const fits = (before: string[], after: string[]) => before.length + after.length <= DIFF_LINES && (before.length + 1) * (after.length + 1) <= DIFF_CELLS;

/** Which of a call's diffs show as two sides in `DiffViewer`: those that fit it, when comparing all of them here takes at most `DIFF_CELLS` cells together; else none, and every diff shows as its changed stretch. */
function sides(list: Stretch[]): boolean[] {
  const fit = list.map((d) => fits(d.before, d.after));
  const cells = list.reduce((n, d, i) => n + (fit[i] ? d.a.length * d.b.length : 0), 0);
  return cells <= DIFF_CELLS ? fit : list.map(() => false);
}

/** The length of the longest common run of lines of `a` and `b`, by the row-by-row table `DiffViewer` compares with. */
function common(a: string[], b: string[]): number {
  const row = new Int32Array(b.length + 1);
  for (const line of a) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j];
      row[j] = line === b[j - 1] ? diag + 1 : Math.max(up, row[j - 1]);
      diag = up;
    }
  }
  return row[b.length];
}

/** What a tool call's row shows beside its title: a finished command's exit code (null when the agent sent none) and how long it ran, or the lines marked removed and added in the call's diffs as they open (`sides`). */
export type ToolFacts = { type: "command"; exit: number | null; ms: number } | { type: "diff"; added: number; removed: number } | null;

export function toolFacts(block: { tool: Tool; start: number; end: number }): ToolFacts {
  const tool = block.tool;
  const list = stretches(tool);
  if (list.length) {
    const whole = sides(list);
    let [added, removed] = [0, 0];
    list.forEach((d, i) => {
      const kept = whole[i] ? common(d.a, d.b) : 0;
      [added, removed] = [added + d.added.length - kept, removed + d.gone.length - kept];
    });
    return { type: "diff", added, removed };
  }
  if (tool.kind !== "execute" || (tool.status !== "completed" && tool.status !== "failed")) return null;
  return { type: "command", exit: ran(tool, outputText(tool)).exit, ms: block.end - block.start };
}

/** A tool call's output and whether it came from the terminal: the terminal's output, else a string `rawOutput`, else the text content blocks other than the call's description, else `rawOutput` as JSON unless it only carries the exit code. */
function outputText(tool: Tool): { text: string | null; terminal: boolean } {
  const description = field(tool.input, "description");
  const texts = (tool.content ?? []).filter((block) => {
    const b = block as { type?: string; content?: { type?: string; text?: unknown } };
    return b.type === "content" && b.content?.type === "text" && b.content.text !== description;
  });
  const rest = exitOnly(tool.output) === null ? tool.output : null;
  if (tool.terminal) return { text: tool.terminal, terminal: true };
  return { text: typeof rest === "string" ? rest : texts.length ? contentText(texts) : rest != null ? shown(rest) : null, terminal: false };
}

/** A command's output and exit code: the terminal's code, else a `rawOutput` of only `{ exit_code }`; without either, a failed command's text output (not the terminal's bytes) leads with `Exit code N`, which leaves the output. */
function ran(tool: Tool, said: { text: string | null; terminal: boolean }): { output: string | null; exit: number | null } {
  const reported = tool.exit ?? exitOnly(tool.output);
  const lead = reported === null && !said.terminal && tool.status === "failed" ? said.text?.match(/^Exit code (-?\d+)(?:\r?\n|$)/) : null;
  return { output: lead ? said.text!.slice(lead[0].length) : said.text, exit: reported ?? (lead ? Number(lead[1]) : null) };
}

/** Picks a tool call's view by its kind, input and content (`outputText`, `ran`); the raw view leaves out terminal references and an exit-code-only `rawOutput`. */
export function toolView(tool: Tool): ToolView {
  const out = outputText(tool);
  const said = out.text;
  const list = stretches(tool);
  const whole = sides(list);
  const diffs = list.map((d, i): Diff => (whole[i] ? { path: d.path, before: d.before, after: d.after } : { path: d.path, text: clip(hunk(d), "head") }));
  if (diffs.length) return { type: "diff", diffs, output: tool.status === "failed" && said !== null ? clip(said, "head") : null };
  const command = tool.kind === "execute" ? field(tool.input, "command") : null;
  if (command !== null) {
    const { output, exit } = ran(tool, out);
    return { type: "command", command: clip(command, "head"), output: output ? clip(output, "tail") : null, exit };
  }
  if (said !== null && tool.kind === "read") return { type: "result", path: field(tool.input, "file_path", "path"), text: clip(said, "head") };
  if (said !== null && tool.kind === "search") return { type: "result", path: null, text: clip(said, "head") };
  const blocks = (tool.content ?? []).filter((block) => (block as { type?: string }).type !== "terminal");
  const rest = exitOnly(tool.output) === null ? tool.output : null;
  const raw = tool.terminal ? tool.terminal : (rest ?? (blocks.length ? contentText(blocks) : null));
  return { type: "raw", input: tool.input != null ? clip(shown(tool.input), "head") : null, output: raw != null ? clip(shown(raw), "head") : null };
}
