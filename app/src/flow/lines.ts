import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { type Block, ENDED, isOpener, type Row, startSeq } from "./model";

export type Call = Extract<Block, { type: "tool" }>;
/** Tool calls in a row as one line (A119); while `open`, the calls follow it as rows of their own. `live` while the run they belong to goes on, `failed` how many failed, those of their subagents too. */
export type Calls = { type: "calls"; key: string; calls: readonly Call[]; open: boolean; live: boolean; failed: number };
type Used = Extract<ThreadEvent, { type: "usage" }>;
/** How long a finished turn took from `start`, before its closing answer, and the tokens its agent told apart. */
export type Worked = { type: "worked"; key: string; start: number; ms: number; used: Used | null };
/** What the list shows: the thread's rows with calls in a row folded and each finished turn's time. */
export type Line = Row | Calls | Worked;

/** Calls whose first events fall in the same span of this many seqs share a line, so a run of any length still leaves rows to scroll and to drop, whichever pages are held. */
export const SPAN = 128;
/** A turn shorter than this shows no time. */
const SHORT = 1000;

type Opener = Extract<Block, { type: "user" | "retry" }>;

/** The first of `events` at or past `seq`. */
function find(events: readonly ThreadEvent[], seq: number): number {
  let [lo, hi] = [0, events.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** When the event `seq` happened, or the first one held after it. */
export const timeOf = (events: readonly ThreadEvent[], seq: number): number | null => events[find(events, seq)]?.at ?? null;

/** The usage a turn ended with, if its agent told more than the total; Core writes it after all the agent did. */
function usedIn(events: readonly ThreadEvent[], from: number, to: number): Used | null {
  for (let i = to - 1; i >= from; i--) {
    const e = events[i];
    if (e.type === "usage") return USED.some((k) => k !== "tokens" && e[k] !== undefined) ? e : null;
    if (e.type === "text" || e.type === "thought" || e.type === "tool") return null;
  }
  return null;
}

/** The counts of a usage in the order they are listed: the total is the input, the cache's two and the output, of which the thought is a part. */
export const USED = ["input", "cached_read", "cached_write", "output", "thought", "tokens"] as const;

export type Laid = {
  lines: Line[];
  /** The line that begins the latest turn, -1 when its start is not held. */
  latest: number;
  /** The closing answer of each finished turn, by its row's key, with when it ended. */
  answers: ReadonlyMap<string, number>;
  /** The lines right below a user's message or a closing answer, by key. */
  below: ReadonlySet<string>;
  /** The calls listed under an open line or an open call, by key. */
  under: ReadonlySet<string>;
  /** The place in `lines` of each row, or of the closed line or call that holds it, and of each line's own key; made when asked for. */
  home: () => ReadonlyMap<string, number>;
  /** What subagents did, by the key of the call that started them. */
  inside: Inside;
};

export type Now = {
  events: readonly ThreadEvent[];
  /** The latest turn runs. */
  running: boolean;
  /** The number of the turn the events begin in, if known. */
  turn?: number | null;
  /** Another value whenever a line was opened or closed. */
  state: unknown;
  /** Another value whenever `shows` may answer differently. */
  details: unknown;
  /** The call was in a line the user opened. */
  opened: (call: Call) => boolean;
  /** These calls are in an open line, which `opened` is to tell from now on, also once they were dropped and read back. */
  keep: (calls: readonly Call[]) => void;
  /** The user opened this call by itself, so it stays out of a closed line or call. */
  apart: (call: Call) => boolean;
  /** The ids of the calls `apart` tells of. */
  pinned: () => Iterable<string>;
  /** The call shows its details, and with them the calls a subagent made under it. */
  shows: (call: Call) => boolean;
};
/** A row from which the lines depend on nothing above, and how many lines come before it. */
type Mark = { row: number; line: number };

/** What may follow a turn's closing answer. */
const isTail = (r: Row) => r.type === "changes" || r.type === "done" || r.type === "error" || r.type === "plan";

/** The calls made under one, how many of them failed, and those that run or started others, by key. */
type Kids = { calls: readonly Call[]; failed: number; going: ReadonlyMap<string, Call> };
export type Inside = ReadonlyMap<string, Kids>;

/** All calls made under `call`, by its subagent and by those that one started. */
export const under = (inside: Inside, call: Call): readonly Call[] => (inside.get(call.key)?.calls ?? []).flatMap((c) => [c, ...under(inside, c)]);

/** How many of the calls made under `call` failed. */
export function failures(inside: Inside, call: Call): number {
  const kids = inside.get(call.key);
  if (!kids) return 0;
  let n = kids.failed;
  for (const c of kids.going.values()) n += failures(inside, c);
  return n;
}

/** The rows without the calls a subagent made, which stand under the call that started it; one whose starter is not held stays a row. Laid out on from the first row that differs. */
class Nest {
  private all: readonly Row[] = [];
  rows: readonly Row[] = [];
  inside: Inside = new Map();
  /** The calls of each id so far with their starters' keys, the latest last. */
  private ids = new Map<string, { call: Call; parent: string | null }[]>();

  /** The key of the call that started each call a subagent made, by its key. */
  private starters = new Map<string, string>();

  /** Takes `all`, whose first `same` rows are those taken before; returns how many of its rows at the start stand as before. */
  update(all: readonly Row[], same: number): number {
    const rows = this.rows.slice();
    const inside = new Map(this.inside);
    type Draft = { calls: Call[]; failed: number; going: Map<string, Call> };
    const mine = new Map<string, Draft>();
    let first = Infinity;
    const change = (key: string, by: (kids: Draft) => void) => {
      const was = inside.get(key);
      const kids = mine.get(key) ?? { calls: was?.calls.slice() ?? [], failed: was?.failed ?? 0, going: new Map(was?.going) };
      mine.set(key, kids);
      by(kids);
    };
    const starts = (key: string) => (mine.get(key) ?? inside.get(key))?.calls.length;
    const failed = (c: Call) => Number(c.tool.status === "failed");
    for (let i = this.all.length - 1; i >= same; i--) {
      const r = this.all[i];
      const own = r.type === "tool" ? this.ids.get(r.tool.id)! : [];
      const parent = own.pop()?.parent ?? null;
      if (r.type === "tool" && !own.length) this.ids.delete(r.tool.id);
      if (parent === null) rows.pop();
      else
        change(parent, (kids) => {
          kids.calls.pop();
          kids.failed -= failed(r as Call);
          kids.going.delete(r.key);
          this.starters.delete(r.key);
        });
    }
    first = rows.length;
    for (let i = same; i < all.length; i++) {
      const r = all[i];
      if (r.type !== "tool") {
        rows.push(r);
        continue;
      }
      const starter = r.tool.parent ? this.ids.get(r.tool.parent)?.at(-1) : undefined;
      const parent = starter?.call.key ?? null;
      if (!this.ids.has(r.tool.id)) this.ids.set(r.tool.id, []);
      this.ids.get(r.tool.id)!.push({ call: r, parent });
      if (!starter) {
        rows.push(r);
        continue;
      }
      change(starter.call.key, (kids) => {
        kids.calls.push(r);
        kids.failed += failed(r);
        if (!ENDED.has(r.tool.status) || starts(r.key)) kids.going.set(r.key, r);
      });
      this.starters.set(r.key, starter.call.key);
      if (starter.parent !== null) change(starter.parent, (kids) => kids.going.set(starter.call.key, starter.call));
    }
    for (const [key, kids] of mine) {
      if (kids.calls.length) inside.set(key, kids);
      else inside.delete(key);
      let top = key;
      for (let up: string | undefined = top; up !== undefined; up = this.starters.get(top)) top = up;
      const at = rows.findLastIndex((r) => r.key === top);
      if (at >= 0) first = Math.min(first, at);
    }
    this.all = all;
    this.rows = rows;
    if (mine.size) this.inside = inside;
    return first;
  }

  /** The calls under `call` that run, started others or are of the ids `pinned`, in their order. */
  shown(call: Call, pinned: Iterable<string>): readonly Call[] {
    const kids = this.inside.get(call.key);
    if (!kids) return [];
    const out = new Map(kids.going);
    for (const id of pinned) for (const c of this.ids.get(id) ?? []) if (c.parent === call.key) out.set(c.call.key, c.call);
    return [...out.values()].sort((a, b) => a.first - b.first);
  }
}

/** Folds calls in a row and adds the times, a step after `rows`; a line keeps its key while any call it had is in it, so pages read and dropped above move nothing. */
export class Lines {
  private names = new Map<string, string>();
  private kept = new Map<string, Calls | Worked>();
  /** The time of the last turn once shown, while the turn is taken to run: the session may run before the events of its next turn come. */
  private aside: Worked | null = null;
  private prior: { all: readonly Row[]; rows: readonly Row[]; now: Now; turns: Mark[]; marks: Mark[]; laid: Laid } | null = null;
  /** Null until a subagent's call comes. */
  private nest: Nest | null = null;

  /** Where to go on from while nothing was opened or closed and the first `same` rows are as before: the last mark above the rest, inside the turn while the same one runs, else at the start of a turn. */
  private resume(rows: readonly Row[], now: Now, same: number): Mark | undefined {
    const p = this.prior;
    if (!p || p.now.state !== now.state || (this.nest && p.now.details !== now.details)) return undefined;
    const mark = now.running && p.now.running ? p.marks.findLast((m) => m.row <= same) : undefined;
    return mark && !rows.slice(mark.row).some(isOpener) ? mark : p.turns.findLast((m) => m.row < same);
  }

  /** Lays `all` out; `delta` tells how many of its rows at the start are those of `from`, laid out before. */
  lay(all: readonly Row[], now: Now, delta?: { from: readonly Row[]; same: number }): Laid {
    if (!this.prior) this.nest = null;
    let stay = 0;
    if (this.prior && delta?.from === this.prior.all) stay = delta.same;
    else while (this.prior && stay < all.length && all[stay] === this.prior.all[stay]) stay++;
    if (!this.nest && all.slice(stay).some((r) => r.type === "tool" && r.tool.parent)) {
      this.nest = new Nest();
      stay = 0;
    }
    if (this.nest) stay = this.nest.update(all, stay);
    const rows = this.nest?.rows ?? all;
    const inside = this.nest?.inside ?? NONE;
    const at = this.resume(rows, now, stay);
    const prior = at && this.prior!;
    let lines: Line[] = prior ? prior.laid.lines.slice(0, at.line) : [];
    const answers = draft(prior?.laid.answers ?? new Map<string, number>(), (m) => new Map(m));
    const listed = draft(prior?.laid.under ?? new Set<string>(), (m) => new Set(m));
    const below = draft(prior?.laid.below ?? new Set<string>(), (m) => new Set(m));
    /** The starts of turns, and the marks inside the last turn while it runs. */
    const turns = prior?.turns ?? [];
    let marks = prior?.marks ?? [];
    for (const list of [turns, marks]) while (list.length && list[list.length - 1].row > at!.row) list.pop();
    const [names, kept] = prior ? [this.names, this.kept] : [new Map<string, string>(), new Map<string, Calls | Worked>()];
    let [wasNamed, wasKept] = [this.names, this.kept];
    if (prior) {
      [wasNamed, wasKept] = [new Map(), new Map()];
      for (const r of prior.rows.slice(at.row)) {
        const name = names.get(r.key);
        if (name !== undefined) wasNamed.set(r.key, name);
        names.delete(r.key);
        if (answers.now().has(r.key)) answers.own().delete(r.key);
      }
      for (const { key } of prior.laid.lines.slice(at.line)) {
        if (below.now().has(key)) below.own().delete(key);
        if (listed.now().has(key)) listed.own().delete(key);
        const line = kept.get(key);
        if (line) wasKept.set(key, line);
        kept.delete(key);
      }
    }
    if (this.aside) wasKept.set(this.aside.key, this.aside);
    /** The time of the turn that `opener` begins, or with its start dropped goes on from what was read while it was held; `last` is its last row but its tail, its events end before `to`, and unless `fresh` it is told only of a turn whose time was shown. */
    const timed = (opener: Opener | null, last: Row | null, to: number, fresh: boolean): Worked | null => {
      const key = `worked:${(opener ? opener.turn : now.turn) ?? last?.key}`;
      const was = wasKept.get(key) as Worked | undefined;
      if (!fresh && !was) return null;
      const from = opener ? find(now.events, startSeq(opener)) : 0;
      const start = (opener ? now.events[from]?.at : was?.start) ?? 0;
      const ms = (now.events[to - 1]?.at ?? 0) - start;
      return ms < SHORT ? null : { type: "worked", key, start, ms, used: usedIn(now.events, from, to) ?? was?.used ?? null };
    };
    const list = (c: Call) => void (listed.now().has(c.key) || listed.own().add(c.key));
    const same = <T extends Calls | Worked>(line: T, equal: (was: T) => boolean): T => {
      const was = wasKept.get(line.key) as T | undefined;
      const out = was && was.type === line.type && equal(was) ? was : line;
      kept.set(out.key, out);
      return out;
    };
    const loose = (c: Call, live: boolean) => (live && !ENDED.has(c.tool.status)) || now.apart(c);
    const put = (calls: readonly Call[], live: boolean) => {
      for (const c of calls) {
        lines.push(c);
        if (now.shows(c)) {
          const its = inside.get(c.key)?.calls ?? [];
          its.forEach(list);
          put(its, live);
        } else outside(c, live);
      }
    };
    /** Lists what a closed call may not hide: the calls under it that run or that the user opened. */
    const outside = (call: Call, live: boolean) => {
      for (const c of this.nest?.shown(call, now.pinned()) ?? []) {
        if (loose(c, live)) {
          list(c);
          put([c], live);
        } else outside(c, live);
      }
    };
    const fold = (run: readonly Call[], base: number, live: boolean, going: boolean) => {
      for (let i = 0; i < run.length; ) {
        if (live && i > 0) marks.push({ row: base + i, line: lines.length });
        const span = Math.floor(run[i].first / SPAN);
        let end = i + 1;
        while (end < run.length && Math.floor(run[end].first / SPAN) === span) end++;
        const part = run.slice(i, end);
        i = end;
        const done = part.filter((c) => !loose(c, live));
        const was = part.map((c) => wasNamed.get(c.key)).find((k) => k !== undefined && !kept.has(k));
        const open = part.some(now.opened);
        const calls = open ? part.filter((c) => !live || ENDED.has(c.tool.status)) : done;
        if (calls.length < 2) {
          put(part, live);
          continue;
        }
        const key = was ?? `calls:${calls[0].key}`;
        for (const c of calls) names.set(c.key, key);
        if (open) now.keep(calls);
        const failed = calls.reduce((n, c) => n + Number(c.tool.status === "failed") + failures(inside, c), 0);
        lines.push(same({ type: "calls", key, calls, open, live: going && end === run.length, failed }, (w) => w.open === open && w.failed === failed && w.live === (going && end === run.length) && w.calls.length === calls.length && w.calls.every((c, k) => c === calls[k])));
        if (open) {
          part.forEach(list);
          put(part, live);
        } else for (const c of part) loose(c, live) ? put([c], live) : outside(c, live);
      }
    };
    for (let i = at?.row ?? 0; i < rows.length; ) {
      const first = rows[i];
      const opener = isOpener(first) ? first : null;
      if (opener) {
        if (turns.at(-1)?.row !== i) turns.push({ row: i, line: lines.length });
        lines.push(rows[i++]);
      }
      let stop = i;
      while (stop < rows.length && !isOpener(rows[stop])) stop++;
      const live = now.running && stop === rows.length;
      if (opener) marks = [];
      let tail = stop;
      while (tail > i && isTail(rows[tail - 1])) tail--;
      const last = tail > i ? rows[tail - 1] : null;
      const answer = !live && last?.type === "text" ? last : null;
      if (answer) answers.own().set(answer.key, timeOf(now.events, answer.to) ?? 0);
      const time = live ? null : timed(opener, last, stop < rows.length ? find(now.events, startSeq(rows[stop] as Block)) : now.events.length, opener !== null && rows.slice(i, stop).some((r) => r.type === "tool"));
      const worked = time && same(time, (w) => w.start === time.start && w.ms === time.ms && w.used === time.used);
      const before = answer ? tail - 1 : tail;
      for (let k = i; k < stop; ) {
        if (worked && k === before) lines.push(worked);
        const r = rows[k];
        if (r.type !== "tool") {
          lines.push(r);
          k++;
          if (live) marks.push({ row: k, line: lines.length });
          continue;
        }
        let end = k;
        while (end < stop && rows[end].type === "tool" && !(worked && end > k && end === before)) end++;
        fold(rows.slice(k, end) as Call[], k, live, live && end === rows.length);
        k = end;
      }
      if (worked && before === stop) lines.push(worked);
      i = stop;
    }
    for (let i = Math.max(1, at?.line ?? 1); i < lines.length; i++) if (lines[i - 1].type === "user" || answers.now().has(lines[i - 1].key)) below.own().add(lines[i].key);
    this.names = names;
    this.kept = kept;
    this.aside = null;
    if (now.running && rows.length) {
      // Gone on from inside the turn, its start is a row laid out before.
      const begin = turns.at(-1)?.row ?? -1;
      let k = rows.length - 1;
      while (k > begin && isTail(rows[k])) k--;
      this.aside = timed(begin < 0 ? null : (rows[begin] as Opener), k > begin ? rows[k] : null, now.events.length, false);
    }
    if (prior && lines.length === prior.laid.lines.length && lines.every((l, i) => i < at.line || l === prior.laid.lines[i])) lines = prior.laid.lines;
    const laid: Laid = { lines, latest: turns.at(-1)?.line ?? -1, answers: answers.done(), under: listed.done(), below: below.done(), inside, home: once(() => places(lines, inside)) };
    this.prior = { all, rows, now, turns, marks, laid };
    return laid;
  }
}

const NONE: Inside = new Map();

/** A map or set gone on from: `own` copies it before the first change, and `done` gives back the first one when it holds the same after all, so that its readers need not run again. */
function draft<T extends ReadonlyMap<string, unknown> | ReadonlySet<string>, M extends T>(was: T, copy: (was: T) => M) {
  let mine: M | null = null;
  const value = (all: T, key: string) => ("get" in all ? all.get(key) : all.has(key));
  return {
    now: (): T => mine ?? was,
    own: (): M => (mine ??= copy(was)),
    done: (): T => (!mine || (mine.size === was.size && [...mine.keys()].every((k) => was.has(k) && value(mine!, k) === value(was, k))) ? was : mine),
  };
}

const once = <T>(make: () => T) => {
  let made: T | undefined;
  return () => (made ??= make());
};

function places(lines: readonly Line[], inside: Inside): Map<string, number> {
  const home = new Map<string, number>();
  for (const [i, line] of lines.entries()) for (const key of line.type === "calls" ? [line.key, ...line.calls.map((c) => c.key)] : [line.key]) home.set(key, i);
  // Under an open line its calls have rows of their own.
  for (const [i, line] of lines.entries()) if (line.type === "tool") home.set(line.key, i);
  // From what holds them down, as a call read back may come after those under it.
  const hold = (key: string, at: number) => {
    for (const c of inside.get(key)?.calls ?? []) {
      if (home.has(c.key)) continue;
      home.set(c.key, at);
      hold(c.key, at);
    }
  };
  for (const [key, at] of [...home]) hold(key, at);
  return home;
}

/** The place in `rows` of the first row that line `k` and the calls listed with it show, so that dropping those above takes nothing from a line below; -1 past the last. */
export function flat(rows: readonly Row[], lines: readonly Line[], k: number): number {
  let from = Math.max(0, k);
  while (lines[from]?.type === "worked") from++;
  // Calls folded into a line stand before those listed by themselves, though some of these began earlier.
  let at = from;
  while (lines[at]?.type === "tool") at--;
  if (lines[at]?.type === "calls") from = at;
  const line = lines[from];
  if (!line) return -1;
  let first = line.type === "calls" ? line.calls[0] : line;
  for (let i = from + 1; line.type === "calls" && lines[i]?.type === "tool"; i++) if ((lines[i] as Call).first < (first as Call).first) first = lines[i] as Call;
  return rows.findLastIndex((r) => r.key === first.key);
}

/** The first event of a line's own; null for a changes card and a turn's time, which have none. */
const ownSeq = (line: Line): number | null => (line.type === "changes" || line.type === "worked" ? null : line.type === "calls" ? line.calls[0].first : startSeq(line));

/** The event read where line `k` stands: its own first, else that of the nearest line above, which a card and a time always have. */
export function seqAt(lines: readonly Line[], k: number): number | null {
  for (let i = Math.min(k, lines.length - 1); i >= 0; i--) {
    const seq = ownSeq(lines[i]);
    if (seq !== null) return seq;
  }
  return null;
}

const KINDS = ["read", "search", "fetch", "edit", "run", "other"] as const;
type Kind = (typeof KINDS)[number];
const KIND: Partial<Record<NonNullable<Tool["kind"]>, Kind>> = { read: "read", search: "search", fetch: "fetch", edit: "edit", delete: "edit", move: "edit", execute: "run" };

/** The file a call names, for counting each file once. */
function fileOf(tool: Tool): string | null {
  const input = tool.input as Record<string, unknown> | null | undefined;
  for (const name of ["file_path", "path"]) if (input && typeof input === "object" && typeof input[name] === "string") return input[name];
  for (const block of tool.content ?? []) {
    const b = block as { type?: string; path?: unknown };
    if (b.type === "diff" && typeof b.path === "string") return b.path;
  }
  return null;
}

/** How many of each kind the calls are, in the order the kinds first come up, files counted once. */
export function tally(calls: readonly Call[]): { kind: Kind; n: number }[] {
  const seen = new Map<Kind, Set<string>>();
  for (const c of calls) {
    const kind = KIND[c.tool.kind ?? "other"] ?? "other";
    const file = kind === "read" || kind === "edit" ? fileOf(c.tool) : null;
    if (!seen.has(kind)) seen.set(kind, new Set());
    seen.get(kind)!.add(file ?? `#${c.key}`);
  }
  return [...seen].map(([kind, set]) => ({ kind, n: set.size }));
}
