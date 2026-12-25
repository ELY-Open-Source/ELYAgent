import type { IconGlyph } from "ely/ui";
import { type Head, NO_HEAD, opens } from "../net/core";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Question } from "../protocol/Question";
import type { QuestionAnswer } from "../protocol/QuestionAnswer";
import type { Status } from "../protocol/Status";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";

type ToolKind = NonNullable<Tool["kind"]>;

/** One block of the flow; `key` stays the same as events stream into it, `first`/`last` (`from`/`to` for text) are the seqs of its first and latest events; a tool's `start` and `end` are their times; `called` marks a turn that took up a call begun in an earlier one, `joined` a message sent into the turn that ran, which begins none. */
export type Block =
  | { type: "user"; key: string; text: string; turn: number | null; called?: true; joined?: true }
  | { type: "asked"; key: string; questions: readonly Question[]; answers: readonly QuestionAnswer[]; ended: "answered" | "skipped" | null; first: number; last: number }
  | { type: "retry"; key: string; turn: number; called?: true }
  | { type: "text"; key: string; text: string; from: number; to: number }
  | { type: "thought"; key: string; text: string; first: number; last: number }
  | { type: "tool"; key: string; tool: Tool; first: number; last: number; start: number; end: number }
  | { type: "consult"; key: string; role: string; ms: number; first: number }
  | { type: "plan"; key: string; steps: readonly Step[]; first: number; last: number }
  | { type: "done"; key: string; last: number }
  | { type: "error"; key: string; last: number; reason: Reason };

/** Where a finished turn's file changes show, keyed by `turn`, the number Core gave it, so an older page loading above keeps the row; `settled` once a later turn shows agent output, which comes only after the next turn's checkpoint. */
export type Changes = { type: "changes"; key: string; turn: number; settled: boolean };
/** A row of the flow: a block, or a finished turn's file changes. */
export type Row = Block | Changes;

type StuckKey = "flow.stuck.no_progress" | "flow.stuck.goal_limit" | "flow.stuck.needs_login" | "flow.stuck.mode_lost" | "flow.stuck.failed";
/** Why a stuck session stopped: a copy key, and the raw detail when the key alone does not say it. */
type Stuck = { key: StuckKey; detail: string | null };
/** What an error row says: a stuck reason's copy, or the generic one with the raw detail. */
type Reason = { key: StuckKey | "flow.error.failed"; detail: string | null };
export type Took = { key: "time.seconds"; values: { s: number } } | { key: "time.minutes"; values: { m: number; s: number } };

/** `draft` with `text` quoted at its end, and room to write below. */
export const quoted = (draft: string, text: string): string => `${draft.trimEnd() ? `${draft.trimEnd()}\n\n` : ""}${text.trim().split("\n").map((line) => `> ${line}`.trimEnd()).join("\n")}\n\n`;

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

/** What appending carries between events: the last tool call and form of each id, the places of blocks replaced since it was last cleared, where the current turn's blocks start, the chunk kind being joined, the turn's number and the last status. */
type State = { tools: Map<string, number>; forms: Map<string, number>; changed: Set<number>; since: number; joining: Joining; turn: number | null; status: Status | null };
const begin = (head: Head): State => ({ tools: new Map(), forms: new Map(), changed: new Set(), since: 0, joining: null, turn: head.turn, status: head.status });
/** The blocks a list starts with: the plan of the turn its events begin in. */
const planned = ({ plan }: Head): Block[] => (plan ? [{ type: "plan", key: `plan:${plan.first}`, ...plan }] : []);

/** The statuses a call ends with; its id then named in a later turn is a new call. */
export const ENDED: ReadonlySet<Tool["status"]> = new Set(["completed", "failed"] as const);

const callOf = ({ seq: _seq, at: _at, type: _type, ...tool }: Extract<ThreadEvent, { type: "tool" }>): Tool => tool;

/** Keeps an agent's form as one block from its request to its end; an end whose request is not here shows the answers it has. */
function form(out: Block[], { forms, changed }: State, event: Extract<ThreadEvent, { type: "permission" }>): void {
  const ended = event.outcome ? (typeof event.outcome === "object" && event.outcome.chosen === "accept" ? "answered" : "skipped") : null;
  const at = forms.get(event.id);
  if (event.questions && !event.outcome) {
    forms.set(event.id, out.length);
    out.push({ type: "asked", key: `asked:${event.seq}`, questions: event.questions, answers: [], ended, first: event.seq, last: event.seq });
  } else if (at !== undefined) {
    out[at] = { ...(out[at] as Extract<Block, { type: "asked" }>), answers: event.answers ?? [], ended, last: event.seq };
    changed.add(at);
  }
  if (at === undefined && event.outcome && event.answers?.length) out.push({ type: "asked", key: `asked:${event.seq}`, questions: [], answers: event.answers, ended, first: event.seq, last: event.seq });
}

/** The labels picked and words written in one answer. */
const said = (a: QuestionAnswer, q?: Question) => [...(a.picked ?? []).map((v) => q?.options?.find((o) => o.value === v)?.label ?? v), ...(a.text ? [a.text] : [])].join(", ");

/** What the user answered, a line for each question answered: the question's short name, and the labels picked and words written. */
export function answered({ questions, answers }: Pick<Extract<Block, { type: "asked" }>, "questions" | "answers">): string {
  return answers
    .map((a) => {
      const q = questions.find((q) => q.id === a.id);
      return q ? `${q.header ?? q.text}: ${said(a, q)}` : said(a);
    })
    .join("\n");
}

/** An ended form as the conversation keeps it, a line for each question, answered or not: the question in full, or its short name when it has no words, then the answer; only the answers when the questions are on a page not read. */
export function recap({ questions, answers }: Pick<Extract<Block, { type: "asked" }>, "questions" | "answers">): string {
  if (!questions.length) return answers.map((a) => said(a)).join("\n");
  return questions
    .map((q) => {
      const name = q.text.trim().replace(/\s*\n\s*/g, " ") || (q.header ?? "");
      const a = answers.find((a) => a.id === q.id);
      return a ? `${name}${/[?？:：]$/.test(name) ? "" : ":"} ${said(a, q)}` : name;
    })
    .join("\n");
}

function appendEvents(out: Block[], state: State, events: readonly ThreadEvent[], start: number): void {
  const tools = state.tools;
  let joining = state.joining;
  const put = (at: number, block: Block) => {
    out[at] = block;
    state.changed.add(at);
  };
  for (let i = start; i < events.length; i++) {
    const event = events[i];
    switch (event.type) {
      case "user":
        joining = null;
        if (!opens(event, state.turn)) {
          state.turn ??= event.turn ?? null;
          out.push({ type: "user", key: `user:${event.seq}`, text: event.text, turn: event.turn ?? null, joined: true });
          break;
        }
        out.push({ type: "user", key: `user:${event.seq}`, text: event.text, turn: event.turn ?? null });
        state.since = out.length;
        state.turn = event.turn ?? null;
        break;
      case "text": {
        const last = out[out.length - 1];
        if (joining === "text" && last?.type === "text") put(out.length - 1, { ...last, text: last.text + event.text, to: event.seq });
        else out.push({ type: "text", key: `text:${event.seq}`, text: event.text, from: event.seq, to: event.seq });
        joining = "text";
        break;
      }
      case "thought": {
        const last = out[out.length - 1];
        if (joining === "thought" && last?.type === "thought") put(out.length - 1, { ...last, text: last.text + event.text, last: event.seq });
        else out.push({ type: "thought", key: `thought:${event.seq}`, text: event.text, first: event.seq, last: event.seq });
        joining = "thought";
        break;
      }
      case "permission":
      case "tool": {
        joining = null;
        if (event.type === "permission") form(out, state, event);
        // An agent names a call as it starts, or asks for permission by name first; an update without a title whose call is not here began before these events.
        const update = event.type === "tool" ? callOf(event) : state.forms.has(event.id) ? undefined : event.tool;
        const at = update ? tools.get(update.id) : undefined;
        const was = at === undefined ? undefined : (out[at] as Extract<Block, { type: "tool" }>);
        const earlier = at !== undefined && at < state.since;
        if (update && update.title != null && (!was || (earlier && ENDED.has(was.tool.status)))) {
          tools.set(update.id, out.length);
          out.push({ type: "tool", key: `tool:${event.seq}`, tool: update, first: event.seq, last: event.seq, start: event.at, end: event.at });
        } else if (update && was) {
          const opener = out[state.since - 1] as Opener;
          if (earlier && update.title != null && !opener.called) put(state.since - 1, { ...opener, called: true });
          put(at!, event.type === "tool" ? { ...was, tool: merge(was.tool, update), last: event.seq, end: Math.max(was.end, event.at) } : { ...was, last: event.seq });
        }
        break;
      }
      case "consult":
        out.push({ type: "consult", key: `consult:${event.seq}`, role: event.role, ms: event.ms, first: event.seq });
        joining = null;
        break;
      case "plan": {
        let at = out.length - 1;
        while (at >= 0 && !isOpener(out[at]) && out[at].type !== "plan") at--;
        const was = out[at];
        if (was?.type === "plan") put(at, { ...was, steps: event.steps, last: event.seq });
        else out.push({ type: "plan", key: `plan:${event.seq}`, steps: event.steps, first: event.seq, last: event.seq });
        joining = null;
        break;
      }
      case "status":
        state.status = event.status;
        if (event.status === "done") out.push({ type: "done", key: `done:${event.seq}`, last: event.seq });
        if (event.status === "running" && event.turn !== undefined && event.turn !== state.turn) {
          state.turn = event.turn;
          out.push({ type: "retry", key: `retry:${event.seq}`, turn: event.turn });
          state.since = out.length;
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
export function blocks(events: readonly ThreadEvent[], head: Head = NO_HEAD): Block[] {
  const out = planned(head);
  appendEvents(out, begin(head), events, 0);
  return out;
}

/** Incremental block builder that keeps earlier block references intact when new events append at the end. */
export class BlockCache {
  /** The ends and the number of the events last seen; events never change once read, so these tell whether a list only adds to them, also the same list grown in place. */
  private seen: { first?: ThreadEvent; last?: ThreadEvent; count: number } = { count: 0 };
  private out: Block[] = [];
  private state = begin(NO_HEAD);
  /** How the last update made its blocks from the ones before: those at the places `changed` replaced, and new ones at the end; null when made anew. */
  grown: { from: readonly Block[]; changed: ReadonlySet<number> } | null = null;

  /** The thread's last status, as of the last update. */
  get status(): Status | null {
    return this.state.status;
  }

  update(events: readonly ThreadEvent[], head: Head = NO_HEAD): Block[] {
    const { first, last, count } = this.seen;
    const more = count > 0 && events.length >= count && events[0] === first && events[count - 1] === last;
    if (more && events.length === count) return this.out;
    if (!more) this.state = begin(head);
    const next = more ? this.out.slice() : planned(head);
    this.state.changed.clear();
    appendEvents(next, this.state, events, more ? count : 0);
    this.seen = { first: events[0], last: events.at(-1), count: events.length };
    this.grown = more ? { from: this.out, changed: this.state.changed } : null;
    this.out = next;
    return next;
  }
}

/** The seq a block starts at, which its key ends with. */
export const startSeq = (b: Block): number => (b.type === "tool" || b.type === "thought" ? b.first : b.type === "text" ? b.from : Number(b.key.slice(b.key.indexOf(":") + 1)));
type Opener = Extract<Block, { type: "user" | "retry" }>;
/** The row begins a turn. */
export const isOpener = (b: Row): b is Opener => (b.type === "user" && !b.joined) || b.type === "retry";

/** The last seq of each call that started others and of all made under it, at any depth. */
function endsOf(list: readonly Block[]): Map<Block, number> {
  const latest = new Map<string, Extract<Block, { type: "tool" }>>();
  const starter = new Map<Block, Block>();
  const ends = new Map<Block, number>();
  for (const b of list) {
    if (b.type !== "tool") continue;
    const parent = b.tool.parent ? latest.get(b.tool.parent) : undefined;
    latest.set(b.tool.id, b);
    if (!parent) continue;
    starter.set(b, parent);
    for (let up: Block | undefined = parent; up; up = starter.get(up)) ends.set(up, Math.max(ends.get(up) ?? (up as typeof parent).last, b.last));
  }
  return ends;
}

/** The seq to drop the events of `list` before, so that row `k` of the rows shown for it and all below stay as they are: no call loses its start, nor the one that started it, nor one still running, whose updates are to come. Null when no block can go. A plan is shown before its place in the list and a changes row has none, so the nearest row at or above `k` that shows a block in its place decides. */
export function trimAt(list: readonly Block[], shown: readonly Row[], k: number): number | null {
  const first = shown.findLast((r, i) => i <= k && r.type !== "plan" && r.type !== "changes") as Block | undefined;
  if (!first) return null;
  const current = list.findLastIndex(isOpener);
  const ends = endsOf(list);
  let reach = 0;
  let seq: number | null = null;
  for (const [i, b] of list.entries()) {
    if (startSeq(b) > startSeq(first)) break;
    if (i > 0 && b.type !== "plan" && startSeq(b) > reach) seq = startSeq(b);
    if (b.type === "tool") reach = Math.max(reach, i > current && !ENDED.has(b.tool.status) ? Infinity : ends.get(b) ?? b.last);
    if (b.type === "asked") reach = Math.max(reach, b.ended ? b.last : Infinity);
  }
  return seq;
}

/** Lays each turn out as rows: its blocks in the order they started, its plan after its last tool call or thought, and its file changes at its end when it has a number and a tool call. `head` is what came before the list. A changes row equal to one in `before` keeps its identity, as blocks do on their own. */
export function rows(list: readonly Block[], before: readonly Row[] = [], { turn, called: begun }: Head = NO_HEAD): Row[] {
  const kept = new Map(before.flatMap((r) => (r.type === "changes" ? [[r.key, r] as const] : [])));
  const said = list.findLastIndex((b) => b.type === "text" || b.type === "thought" || b.type === "tool" || b.type === "plan" || (isOpener(b) && b.called));
  const out: Row[] = [];
  for (let i = 0; i < list.length; ) {
    const head = list[i];
    if (isOpener(head)) {
      [turn, begun] = [head.turn, head.called === true];
      out.push(head);
      i++;
      if (!begun) continue;
    }
    let plan: Block | null = null;
    let [upTo, called, stop] = [-1, begun, i];
    for (; stop < list.length && !isOpener(list[stop]); stop++) {
      const b = list[stop];
      if (b.type === "plan") plan = b;
      else if (b.type !== "asked" || b.ended) out.push(b);
      if (b.type === "tool") called = true;
      if (b.type === "user") turn ??= b.turn;
      if (b.type === "tool" || b.type === "thought") upTo = b.first;
    }
    if (plan) {
      let at = out.length;
      while (at > 0 && !isOpener(out[at - 1]) && out[at - 1].type !== "changes" && startSeq(out[at - 1] as Block) > upTo) at--;
      out.splice(at, 0, plan);
    }
    if (turn !== null && called) {
      const key = `changes:${turn}`;
      const settled = said >= stop;
      const prev = kept.get(key);
      out.push(prev?.settled === settled ? prev : { type: "changes", key, turn, settled });
    }
    i = stop;
  }
  return out;
}

/** What tells the rows of the last turn from its blocks: its number, where it starts in both (-1 when its start is not held), the places of blocks without a row in their order, its plan's place among the rows, and whether it has said something. */
type Turn = { number: number | null; block: number; row: number; without: number[]; plan: number; said: boolean };
const says = (b: Block) => b.type === "text" || b.type === "thought" || b.type === "tool" || b.type === "plan";

/** The rows of a thread that grows: while the same turn goes on only the rows of its new and changed blocks are laid out, as `rows` would. */
export class RowCache {
  private list: readonly Block[] = [];
  private turn: Turn | null = null;
  /** The rows before, `from`, and how many of them at the start are the same rows now. */
  delta: { from: readonly Row[]; same: number } = { from: [], same: 0 };
  rows: readonly Row[] = [];
  /** The last update went on from the rows before. */
  on = false;
  /** The rows of file changes, another array only when one differs. */
  cards: readonly Changes[] = [];

  update(list: readonly Block[], grown: BlockCache["grown"], head: Head): readonly Row[] {
    if (list === this.list) return this.rows;
    const from = this.rows;
    const next = grown?.from === this.list ? this.grow(list, grown.changed) : null;
    this.on = next !== null;
    if (next) [this.rows, this.delta] = [next.rows, { from, same: next.same }];
    else {
      const all = rows(list, from, head);
      let same = 0;
      while (same < all.length && all[same] === from[same]) same++;
      [this.rows, this.delta] = [all, { from, same }];
      const cards = all.filter((r): r is Changes => r.type === "changes");
      if (cards.length !== this.cards.length || cards.some((c, i) => c !== this.cards[i])) this.cards = cards;
      this.begin(list, head);
    }
    this.list = list;
    return this.rows;
  }

  /** Takes note of the last turn, laid out whole. */
  private begin(list: readonly Block[], head: Head): void {
    const block = list.findLastIndex(isOpener);
    let number = block < 0 ? head.turn : (list[block] as Opener).turn;
    const without: number[] = [];
    let said = false;
    for (let i = block + 1; i < list.length; i++) {
      const b = list[i];
      if (b.type === "plan" || (b.type === "asked" && !b.ended)) without.push(i);
      if (b.type === "user") number ??= b.turn;
      said ||= says(b);
    }
    const row = this.rows.findLastIndex(isOpener);
    this.turn = { number, block, row, without, plan: this.rows.findIndex((r, i) => i > row && r.type === "plan"), said };
  }

  /** The rows once blocks at `changed` were replaced and others came; null when more than the last turn's own rows may differ. */
  private grow(list: readonly Block[], changed: ReadonlySet<number>): { rows: readonly Row[]; same: number } | null {
    const { turn } = this;
    if (!turn?.said) return null;
    for (const i of changed) if (i <= turn.block || list[i].type === "asked") return null;
    const card = this.rows.at(-1)?.type === "changes" ? this.rows.at(-1)! : null;
    for (let i = this.list.length; i < list.length; i++) {
      const b = list[i];
      if ((turn.number === null && b.type === "user") || isOpener(b) || b.type === "asked" || (b.type === "plan" && turn.plan >= 0) || (!card && turn.number !== null && b.type === "tool")) return null;
    }
    const out = this.rows.slice(0, card ? -1 : undefined);
    let plan = turn.plan < 0 ? null : out.splice(turn.plan, 1)[0];
    let same = out.length;
    for (const i of changed) {
      // Come and replaced since: it is among the new ones.
      if (i >= this.list.length) continue;
      if (list[i].type === "plan") {
        plan = list[i];
        same = Math.min(same, turn.plan);
        continue;
      }
      const at = turn.row + (i - turn.block) - turn.without.filter((w) => w < i).length;
      out[at] = list[i];
      same = Math.min(same, turn.plan >= 0 && at >= turn.plan ? at + 1 : at);
    }
    for (let i = this.list.length; i < list.length; i++) {
      if (list[i].type === "plan") {
        plan = list[i];
        turn.without.push(i);
      } else out.push(list[i]);
    }
    if (plan) {
      let at = out.length;
      while (at > turn.row + 1 && out[at - 1].type !== "tool" && out[at - 1].type !== "thought") at--;
      out.splice(at, 0, plan);
      if (at !== turn.plan) same = Math.min(same, at, turn.plan < 0 ? at : turn.plan);
      turn.plan = at;
    }
    if (card) out.push(card);
    return { rows: out, same };
  }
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

/** The lines of `text`, ended by LF or CRLF; split at LF first, as splitting a megabyte by a pattern takes 50 times as long. */
function lines(text: string | null | undefined): string[] {
  if (!text) return [];
  const all = text.split("\n");
  const last = all.length - 1;
  for (let i = 0; i < last; i++) if (all[i].endsWith("\r")) all[i] = all[i].slice(0, -1);
  if (last > 0 && all[last] === "") all.pop();
  return all;
}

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
type Diff = { path: string; before: string[]; after: string[] } | { path: string; text: Clip };

/** The most cells `DiffViewer`'s line-by-line comparison may take, (before + 1) × (after + 1) at 4 bytes each. */
export const DIFF_CELLS = 1_000_000;

/** The most lines of both sides `DiffViewer` gets: it builds a view per line, and a 100000-line new file blocked the window for about 4 s. */
export const DIFF_LINES = 5000;

/** How an opened tool call shows: a command with its output and exit code, file diffs, a read or search result, or its raw input and output. */
type ToolView =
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
