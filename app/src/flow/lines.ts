import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { type Block, ENDED, isOpener, type Row, startSeq } from "./model";

export type Call = Extract<Block, { type: "tool" }>;
/** Tool calls in a row as one line (A119); while `open`, the calls follow it as rows of their own. `live` while the run they belong to goes on, `failed` how many failed, those of their subagents too. */
export type Calls = { type: "calls"; key: string; calls: readonly Call[]; open: boolean; live: boolean; failed: number };
/** How long a finished turn took, before its closing answer. */
export type Worked = { type: "worked"; key: string; ms: number };
/** What the list shows: the thread's rows with calls in a row folded and each finished turn's time. */
export type Line = Row | Calls | Worked;

/** Calls whose first events fall in the same span of this many seqs share a line, so a run of any length still leaves rows to scroll and to drop, whichever pages are held. */
export const SPAN = 128;
/** A turn shorter than this shows no time. */
const SHORT = 1000;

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
  /** The calls subagents made, by the key of the call that started them. */
  inside: ReadonlyMap<string, readonly Call[]>;
};

export type Now = {
  events: readonly ThreadEvent[];
  /** The latest turn runs. */
  running: boolean;
  /** Another value whenever a line was opened or closed. */
  state: unknown;
  /** The call was in a line the user opened. */
  opened: (call: Call) => boolean;
  /** These calls are in an open line, which `opened` is to tell from now on, also once they were dropped and read back. */
  keep: (calls: readonly Call[]) => void;
  /** The user opened this call by itself, so it stays out of a closed line or call. */
  apart: (call: Call) => boolean;
  /** The call shows its details, and with them the calls a subagent made under it. */
  shows: (call: Call) => boolean;
};
/** A row from which the lines depend on nothing above, and how many lines come before it. */
type Mark = { row: number; line: number };

/** What may follow a turn's closing answer. */
const isTail = (r: Row) => r.type === "changes" || r.type === "done" || r.type === "error" || r.type === "plan";

const NONE: ReadonlyMap<string, readonly Call[]> = new Map();

/** All calls made under `call`, by its subagent and by those that one started. */
export const under = (inside: ReadonlyMap<string, readonly Call[]>, call: Call): readonly Call[] => (inside.get(call.key) ?? []).flatMap((c) => [c, ...under(inside, c)]);
export const failures = (calls: readonly Call[]): number => calls.filter((c) => c.tool.status === "failed").length;

/** The rows without the calls a subagent made, and those by the key of the call that started it, in order; one whose starter is not held stays a row. */
function nest(all: readonly Row[]): { rows: readonly Row[]; inside: ReadonlyMap<string, readonly Call[]> } {
  if (!all.some((r) => r.type === "tool" && r.tool.parent)) return { rows: all, inside: NONE };
  const inside = new Map<string, Call[]>();
  const latest = new Map<string, Call>();
  const rows = all.filter((r) => {
    if (r.type !== "tool") return true;
    const parent = r.tool.parent ? latest.get(r.tool.parent) : undefined;
    latest.set(r.tool.id, r);
    if (!parent) return true;
    const its = inside.get(parent.key);
    if (its) its.push(r);
    else inside.set(parent.key, [r]);
    return false;
  });
  return { rows, inside };
}

/** Folds calls in a row and adds the times, a step after `rows`; a line keeps its key while any call it had is in it, so pages read and dropped above move nothing. */
export class Lines {
  private names = new Map<string, string>();
  private kept = new Map<string, Calls | Worked>();
  private prior: { rows: readonly Row[]; now: Now; turns: Mark[]; marks: Mark[]; laid: Laid } | null = null;

  /** Where to go on from while nothing was opened or closed: the last mark above every row that differs from those laid out before, inside the turn while the same one runs, else at the start of a turn. */
  private resume(rows: readonly Row[], now: Now): Mark | undefined {
    const p = this.prior;
    if (!p || p.now.state !== now.state) return undefined;
    let same = 0;
    while (same < rows.length && rows[same] === p.rows[same]) same++;
    const mark = now.running && p.now.running ? p.marks.findLast((m) => m.row <= same) : undefined;
    return mark && !rows.slice(mark.row).some(isOpener) ? mark : p.turns.findLast((m) => m.row < same);
  }

  lay(all: readonly Row[], now: Now): Laid {
    const { rows, inside } = nest(all);
    const at = inside.size ? undefined : this.resume(rows, now);
    const prior = at && this.prior!;
    const lines: Line[] = prior ? prior.laid.lines.slice(0, at.line) : [];
    const answers = new Map(prior?.laid.answers);
    const listed = new Set(prior?.laid.under);
    const below = new Set(prior?.laid.below);
    /** The starts of turns, and the marks inside the last turn while it runs. */
    const turns = prior ? prior.turns.filter((m) => m.row <= at.row) : [];
    let marks = prior ? prior.marks.filter((m) => m.row <= at.row) : [];
    const [names, kept] = prior ? [this.names, this.kept] : [new Map<string, string>(), new Map<string, Calls | Worked>()];
    let [wasNamed, wasKept] = [this.names, this.kept];
    if (prior) {
      [wasNamed, wasKept] = [new Map(), new Map()];
      for (const r of prior.rows.slice(at.row)) {
        const name = names.get(r.key);
        if (name !== undefined) wasNamed.set(r.key, name);
        names.delete(r.key);
        answers.delete(r.key);
      }
      for (const { key } of prior.laid.lines.slice(at.line)) {
        below.delete(key);
        const line = kept.get(key);
        if (line) wasKept.set(key, line);
        kept.delete(key);
      }
    }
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
          const its = inside.get(c.key) ?? [];
          for (const sub of its) listed.add(sub.key);
          put(its, live);
        } else outside(c, live);
      }
    };
    /** Lists what a closed call may not hide: the calls under it that run or that the user opened. */
    const outside = (call: Call, live: boolean) => {
      for (const c of inside.get(call.key) ?? []) {
        if (loose(c, live)) {
          listed.add(c.key);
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
        const failed = failures(inside.size ? calls.flatMap((c) => [c, ...under(inside, c)]) : calls);
        lines.push(same({ type: "calls", key, calls, open, live: going && end === run.length, failed }, (w) => w.open === open && w.failed === failed && w.live === (going && end === run.length) && w.calls.length === calls.length && w.calls.every((c, k) => c === calls[k])));
        if (open) {
          for (const c of part) listed.add(c.key);
          put(part, live);
        } else for (const c of part) loose(c, live) ? put([c], live) : outside(c, live);
      }
    };
    for (let i = at?.row ?? 0; i < rows.length; ) {
      const opener = isOpener(rows[i]) ? (rows[i] as Block) : null;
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
      if (answer) answers.set(answer.key, timeOf(now.events, answer.to) ?? 0);
      let worked: Worked | null = null;
      const mark = `worked:${last?.key}`;
      // A turn whose start was dropped keeps the time read while it was held.
      if (!opener && !live) worked = (wasKept.get(mark) as Worked | undefined) ?? null;
      if (worked) kept.set(mark, worked);
      if (opener && !live && rows.slice(i, stop).some((r) => r.type === "tool")) {
        const from = find(now.events, startSeq(opener));
        const to = stop < rows.length ? find(now.events, startSeq(rows[stop] as Block)) : now.events.length;
        const ms = (now.events[to - 1]?.at ?? 0) - (now.events[from]?.at ?? 0);
        if (ms >= SHORT) worked = same({ type: "worked", key: mark, ms }, (w) => w.ms === ms);
      }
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
    for (let i = Math.max(1, at?.line ?? 1); i < lines.length; i++) if (lines[i - 1].type === "user" || answers.has(lines[i - 1].key)) below.add(lines[i].key);
    this.names = names;
    this.kept = kept;
    const laid: Laid = { lines, latest: turns.at(-1)?.line ?? -1, answers: prior && alike(prior.laid.answers, answers) ? prior.laid.answers : answers, under: prior?.laid.under.size === listed.size ? prior.laid.under : listed, below: prior?.laid.below.size === below.size && [...below].every((k) => prior.laid.below.has(k)) ? prior.laid.below : below, inside, home: once(() => places(lines, inside)) };
    this.prior = inside.size ? null : { rows, now, turns, marks, laid };
    return laid;
  }
}

/** Both maps hold the same, so a reader of the first need not run again. */
const alike = <K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>) => a.size === b.size && [...b].every(([k, v]) => a.get(k) === v);

const once = <T>(make: () => T) => {
  let made: T | undefined;
  return () => (made ??= make());
};

function places(lines: readonly Line[], inside: ReadonlyMap<string, readonly Call[]>): Map<string, number> {
  const home = new Map<string, number>();
  for (const [i, line] of lines.entries()) for (const key of line.type === "calls" ? [line.key, ...line.calls.map((c) => c.key)] : [line.key]) home.set(key, i);
  // Under an open line its calls have rows of their own.
  for (const [i, line] of lines.entries()) if (line.type === "tool") home.set(line.key, i);
  for (const [key, calls] of inside) for (const c of calls) if (!home.has(c.key)) home.set(c.key, home.get(key)!);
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
