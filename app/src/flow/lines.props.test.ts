import { expect, test } from "nsh/test";
import { headAfter, NO_HEAD } from "../net/core";
import { forAll, type Rng } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally as counts } from "../tally";
import { Toggles } from "./Calls";
import { Arrivals } from "./Entry";
import { type Call, type Calls, type Line, type Now, failures, flat, Lines, seqAt, SPAN, tally, timeOf, under } from "./lines";
import { BlockCache, blocks, ENDED, RowCache, isOpener, rows, startSeq, trimAt, type Block, type Row } from "./model";

/** A thread mostly of calls, some run at the same time and end later, with replies, thoughts, plans and new turns between; its first seq is `from`. */
function thread(rng: Rng, n: number, from: number): ThreadEvent[] {
  const out: ThreadEvent[] = [];
  const open: string[] = [];
  let turn = 0;
  const push = (e: Record<string, unknown>) => out.push({ seq: from + out.length, at: (from + out.length) * 700, ...e } as ThreadEvent);
  push({ type: "user", text: "u", turn: ++turn });
  while (out.length < n) {
    const kind = rng.int(0, 19);
    if (kind < 10) {
      const id = `c${out.length}`;
      const ends = rng.int(0, 3) > 0;
      if (!ends) open.push(id);
      push({ type: "tool", id, title: id, kind: rng.pick(["read", "edit", "execute", "search"]), status: ends ? rng.pick(["completed", "completed", "failed"]) : "in_progress", input: { path: rng.pick(["a", "b"]) } });
    } else if (kind < 14 && open.length) push({ type: "tool", id: open.splice(rng.int(0, open.length - 1), 1)[0], status: "completed" });
    else if (kind === 14) push({ type: "text", text: "t" });
    else if (kind === 15) push({ type: "thought", text: "t" });
    else if (kind === 16) push({ type: "plan", steps: [{ content: "p", status: "pending" }] });
    else if (kind === 17) push({ type: "consult", role: "r", ms: 5 });
    else if (kind === 19 && rng.bool()) push({ type: "user", text: "joined", turn, joined: true });
    else if (kind === 18 && rng.bool()) {
      open.length = 0;
      push({ type: "user", text: "u", turn: ++turn });
    }
  }
  return out;
}

/** `events` with times, each turn ended with its usage, and in half the threads without the turns' numbers, as an older Core and a Worker's thread have them. */
function told(rng: Rng, events: ThreadEvent[]): ThreadEvent[] {
  const numbered = rng.bool();
  const out: Record<string, unknown>[] = [];
  const end = () => out.push({ type: "usage", tokens: 9, input: out.length }, { type: "status", status: "waiting" });
  for (const e of events) {
    if (out.length && e.type === "user" && !e.joined) end();
    out.push(numbered ? e : { ...e, turn: undefined });
  }
  end();
  return out.map((e, i) => ({ ...e, seq: events[0].seq + i, at: (events[0].seq + i) * 700 }) as ThreadEvent);
}

/** The times `lines` remembers, shown or not. */
function remembered(lines: Lines): string[] {
  const { kept, aside } = lines as unknown as { kept: Map<string, Line>; aside?: Line | null };
  return [...kept.values(), ...(aside ? [aside] : [])].flatMap((l) => (l.type === "worked" ? [JSON.stringify([l.key, l.start, l.ms, l.used])] : [])).sort();
}

const CLOSED = { state: 0, details: 0, pinned: () => [], opened: () => false, keep: () => {}, apart: () => false, shows: () => false } satisfies Partial<Now>;
const failed = (calls: readonly Call[]) => calls.filter((c) => c.tool.status === "failed").length;
const isCalls = (l: { type: string }): l is Calls => l.type === "calls";

test("A119 property: folding loses, doubles and reorders nothing, folds two calls or more and never one that runs, and a line the user opened stays open under the same key through new events, older pages and dropped rows", async () => {
  const met = { folded: 0, "running kept out": 0, "apart kept out": 0, "opened, then a page above": 0, "opened, then dropped above": 0, "opened, then grown": 0, "time kept once its start was dropped": 0, "split by the span": 0 };
  await forAll(1500, (rng, log) => {
    const all = told(rng, thread(rng, rng.int(2, 90), rng.pick([1, SPAN - 20])));
    let [lo, hi] = [rng.int(0, all.length - 1), 0];
    hi = rng.int(lo + 1, all.length);
    let head = headAfter(NO_HEAD, all.slice(0, lo));
    const folds = new Lines();
    let toggles = new Toggles();
    let kept: { key: string; calls: readonly Call[] } | null = null;
    let times = new Map<string, number>();
    for (let step = 0; step < 12; step++) {
      const op = rng.int(0, 3);
      if (op === 0) hi = Math.min(all.length, hi + rng.int(1, 8));
      if (op === 1) lo = Math.max(0, lo - rng.int(1, 12));
      if (op === 2) lo = Math.min(hi - 1, lo + rng.int(1, 12));
      head = headAfter(NO_HEAD, all.slice(0, lo));
      const events = all.slice(lo, hi);
      const running = hi < all.length || rng.bool();
      log.push(`${["append", "page", "drop", "same"][op]} ${lo}-${hi}${running ? " running" : ""}`);
      const list = rows(blocks(events, head), [], head);
      const now = { events, running, turn: head.turn, ...toggles.asked(), shows: () => false };
      const { lines, under, home: places } = folds.lay(list, now);
      const home = places();
      expect(new Set(lines.map((l) => l.key)).size).toBe(lines.length);
      const shown = lines.flatMap((l): Row[] => (l.type === "worked" ? [] : isCalls(l) ? (l.open ? [] : [...l.calls]) : [l]));
      const others = (rs: readonly Row[]) => rs.filter((r) => r.type !== "tool");
      expect(others(shown)).toEqual(others(list));
      expect(shown.map((r) => r.key).sort()).toEqual(list.map((r) => r.key).sort());
      for (const r of list) {
        const at = lines[home.get(r.key)!];
        expect(at === r || (isCalls(at) && at.calls.includes(r as Call))).toBe(true);
      }
      const latest = list.findLastIndex(isOpener);
      for (const l of lines.filter(isCalls)) {
        met.folded++;
        expect(l.calls.length >= 2).toBe(true);
        if (Math.floor(l.calls[0].first / SPAN) !== Math.floor((list.findLast((r) => r.type === "tool") as Call).first / SPAN)) met["split by the span"]++;
        for (const c of l.calls) {
          const runs = running && list.indexOf(c) > latest && !ENDED.has(c.tool.status);
          expect(runs || (!l.open && now.apart(c))).toBe(false);
          expect(under.has(c.key)).toBe(l.open);
        }
      }
      for (const l of lines) if (l.type === "tool" && !under.has(l.key)) {
        if (!ENDED.has(l.tool.status)) met["running kept out"]++;
        if (now.apart(l)) met["apart kept out"]++;
      }
      const again = folds.lay(list, now).lines;
      expect(again.every((l, i) => l === lines[i])).toBe(true);
      if (kept) {
        const still = lines.find((l) => l.key === kept!.key) as Calls | undefined;
        const held = list.filter((r) => kept!.calls.some((c) => c.key === r.key) && !(running && r.type === "tool" && !ENDED.has(r.tool.status)));
        // Two of its calls held and ended keep the line itself, open.
        if (held.length >= 2) {
          expect(still?.open).toBe(true);
          if (op === 1) met["opened, then a page above"]++;
          if (op === 2 && held.length < kept.calls.length) met["opened, then dropped above"]++;
          if (op === 0 && still!.calls.length > kept.calls.length) met["opened, then grown"]++;
          kept = still!;
        } else {
          toggles = new Toggles();
          kept = null;
        }
      }
      const ms = new Map(lines.flatMap((l) => (l.type === "worked" ? [[l.key, l.ms] as const] : [])));
      if (op === 2 && list[0] && list[0].type !== "user" && lines.some((l) => l.type === "worked" && lines.indexOf(l) <= lines.findIndex((x) => x.type === "user") && times.has(l.key))) met["time kept once its start was dropped"]++;
      times = ms;
      if (!kept && rng.bool()) {
        const pick = lines.find((l) => isCalls(l) && !l.open) as Calls | undefined;
        if (pick) {
          toggles.toggleLine(pick, []);
          kept = { key: pick.key, calls: pick.calls };
          log.push(`open ${pick.key}`);
        }
      } else if (rng.int(0, 5) === 0) {
        const one = list.find((r) => r.type === "tool");
        if (one) toggles.pin(one as Call);
      }
    }
  });
  expect(Object.entries(met).filter(([, n]) => n === 0)).toEqual([]);
});

test("A119 property: a line's place among the thread's rows is where the calls in a row it stands among begin, or its own, whichever of its calls is asked about", async () => {
  let inside = 0;
  await forAll(500, (rng) => {
    const events = thread(rng, rng.int(2, 60), 1);
    const list = rows(blocks(events));
    const { lines, home } = new Lines().lay(list, { events, running: false, ...CLOSED });
    for (const [k, r] of list.entries()) {
      const at = flat(list, lines, home().get(r.key)!);
      expect(at <= k).toBe(true);
      expect(at === k || list.slice(at, k + 1).every((x) => x.type === "tool")).toBe(true);
      if (at < k) inside++;
    }
  });
  expect(inside > 0).toBe(true);
});

test("tally counts a file once for reads and edits, every command and search, in the order kinds first come up", () => {
  const call = (n: number, kind: string, status: string, path?: string) => ({ type: "tool", key: `k${n}`, first: n, last: n, tool: { id: `${n}`, kind, status, input: path ? { file_path: path } : null } }) as unknown as Call;
  expect(tally([call(1, "read", "completed", "a"), call(2, "execute", "failed"), call(3, "read", "completed", "a"), call(4, "read", "completed", "b"), call(5, "execute", "completed"), call(6, "delete", "completed", "a"), call(7, "think", "completed")])).toEqual([{ kind: "read", n: 2 }, { kind: "run", n: 2 }, { kind: "edit", n: 1 }, { kind: "other", n: 1 }]);
});

test("a finished turn's time runs from its message to its last event, stands before the answer, and is left out without a call or under a second", () => {
  const of = (list: Record<string, unknown>[], running = false) => {
    const events = list.map((e, i) => ({ seq: i + 1, ...e }) as ThreadEvent);
    const { lines, answers } = new Lines().lay(rows(blocks(events)), { events, running, ...CLOSED });
    return { lines: lines.map((l) => (l.type === "worked" ? `worked ${l.ms}` : l.type)), answers: [...answers.values()] };
  };
  const user = { type: "user", text: "u", at: 1_000 };
  const tool = { type: "tool", id: "a", title: "a", status: "completed", at: 2_000 };
  const text = { type: "text", text: "t", at: 5_000 };
  const end = { type: "status", status: "waiting", at: 6_000 };
  expect(of([user, tool, text, end])).toEqual({ lines: ["user", "tool", "worked 5000", "text"], answers: [5_000] });
  expect(of([user, tool, text], true)).toEqual({ lines: ["user", "tool", "text"], answers: [] });
  expect(of([user, text, end])).toEqual({ lines: ["user", "text"], answers: [5_000] });
  expect(of([user, { ...tool, at: 1_200 }, { ...text, at: 1_500 }])).toEqual({ lines: ["user", "tool", "text"], answers: [1_500] });
  expect(timeOf([], 1)).toBe(null);
});

/** What laying `steps` out one after another remembers after each, going on from the last and starting over. */
function bothWays(all: ThreadEvent[], steps: readonly [from: number, to: number, running: boolean][]) {
  const [cache, drawing, quick, full] = [new BlockCache(), new RowCache(), new Lines(), new Lines()];
  return steps.map(([from, to, running]) => {
    const head = headAfter(NO_HEAD, all.slice(0, from - 1));
    const events = all.slice(from - 1, to);
    const now = { events, running, turn: head.turn, ...CLOSED };
    const drawn = drawing.update(cache.update(events, head), cache.grown, head);
    const a = quick.lay(drawn, now, drawing.delta);
    (full as unknown as { prior: null }).prior = null;
    const b = full.lay(drawn, now);
    const times = (l: typeof a) => l.lines.flatMap((x) => (x.type === "worked" ? [[x.key, x.ms, x.used?.tokens ?? null]] : []));
    return { shown: times(a), over: times(b), kept: remembered(quick), keptOver: remembered(full) };
  });
}
const every2s = (list: object[]) => list.map((e, i) => ({ seq: i + 1, at: (i + 1) * 2_000, ...e }) as ThreadEvent);

test("T229: the usage read while a turn's time does not show is there once it shows again, its start dropped meanwhile", () => {
  const all = every2s([{ type: "user", text: "u", turn: 1 }, { type: "status", status: "running", turn: 1 }, { type: "tool", id: "a", title: "a", status: "completed" }, { type: "text", text: "t" }, { type: "usage", tokens: 4, input: 2 }, { type: "status", status: "waiting" }, { type: "user", text: "late", turn: 1, joined: true }, { type: "user", text: "v", turn: 2 }, { type: "status", status: "running", turn: 2 }]);
  const steps = bothWays(all, [[1, 4, false], [1, 4, true], [1, 6, true], [7, 9, true]]);
  for (const s of steps) expect([s.shown, s.kept]).toEqual([s.over, s.keptOver]);
  expect(steps[3].shown).toEqual([["worked:1", 12_000, 4]]);
});

test("T229: a thread without turn numbers remembers no time but the one that shows once its turn has gone on", () => {
  const all = every2s([{ type: "user", text: "u" }, { type: "tool", id: "a", title: "a", status: "completed" }, { type: "text", text: "t" }, { type: "usage", tokens: 4, input: 2 }, { type: "status", status: "waiting" }]);
  const steps = bothWays(all, [[1, 2, false], [1, 2, true], [1, 3, true], [1, 5, false]]);
  for (const s of steps) expect([s.shown, s.kept]).toEqual([s.over, s.keptOver]);
  expect([steps[3].shown, steps[3].kept.length]).toEqual([[["worked:text:3", 8_000, 4]], 1]);
});

test("T226 property: a row comes in at most once and only when its first event is new at the end the reader follows; opening, pages, rereads, dropped rows and catching up bring in none", async () => {
  const met = { played: 0, "page above": 0, dropped: 0, reread: 0, "not followed": 0, "caught up": 0, "drawn too late": 0 };
  await forAll(1500, (rng, log) => {
    const all = thread(rng, rng.int(10, 80), 1);
    const arrivals = new Arrivals();
    const played = new Map<string, number>();
    let [lo, hi] = [rng.int(1, 5), 6];
    let [top, time] = [0, 0];
    for (let step = 0; step < 20; step++) {
      const op = rng.int(0, 4);
      const was = hi;
      if (op === 0) hi = Math.min(all.length, hi + rng.pick([1, 1, 2, 30]));
      if (op === 1 && lo > 0) lo = Math.max(0, lo - rng.int(1, 5));
      if (op === 2) lo = Math.min(hi - 1, lo + rng.int(1, 5));
      const events = all.slice(lo, hi);
      const list = blocks(events, headAfter(NO_HEAD, all.slice(0, lo)));
      const follows = rng.int(0, 3) > 0;
      const wait = rng.pick([0, 0, 5_000]);
      arrivals.note(events, list, follows, (time += 100));
      time += wait;
      log.push(`${["append", "page", "drop", "reread", "same"][op]} ${lo}-${hi} ${follows} ${wait}`);
      const fresh = new Set(list.filter((b: Block) => startSeq(b) > top).map((b) => b.key));
      for (const b of list) {
        const got = arrivals.take(b.key, time);
        if (!got) continue;
        met.played++;
        played.set(b.key, (played.get(b.key) ?? 0) + 1);
        expect([played.get(b.key), step > 0 && fresh.has(b.key) && follows && wait === 0 && fresh.size <= 6, got]).toEqual([1, true, b.type === "user" ? "sent" : "row"]);
      }
      if (step > 0 && fresh.size) {
        if (!follows) met["not followed"]++;
        else if (fresh.size > 6) met["caught up"]++;
        else if (wait) met["drawn too late"]++;
        else expect([...fresh].every((k) => played.get(k) === 1)).toBe(true);
      }
      if (op === 1) met["page above"]++;
      if (op === 2) met.dropped++;
      if (op === 3) met.reread++;
      top = Math.max(top, all[Math.max(hi, was) - 1].seq);
    }
  });
  expect(Object.entries(met).filter(([, n]) => n === 0)).toEqual([]);
});

test("a subagent's calls show under the call that started it once that is open, are found in it or in its line while closed, and stay rows of their own when it is not held", () => {
  const call = (seq: number, id: string, parent?: string) => ({ seq, at: 0, type: "tool", id, title: id, kind: "read", status: "completed", ...(parent ? { parent } : {}) }) as ThreadEvent;
  const events = [{ seq: 1, at: 0, type: "user", text: "u" } as ThreadEvent, call(2, "task"), call(3, "a", "task"), { seq: 4, at: 0, type: "text", text: "t" } as ThreadEvent, call(5, "b", "task"), call(6, "c", "b"), call(7, "last")];
  const of = (from: number, shown: string[]) => {
    const { lines, under, home } = new Lines().lay(rows(blocks(events.slice(from))), { events, running: false, ...CLOSED, shows: (c) => shown.includes(c.tool.id) });
    return { keys: lines.map((l) => (under.has(l.key) ? "  " : "") + l.key), a: lines[home().get("tool:3")!]?.key, c: lines[home().get("tool:6")!]?.key };
  };
  expect(of(0, [])).toEqual({ keys: ["user:1", "tool:2", "text:4", "tool:7"], a: "tool:2", c: "tool:2" });
  expect(of(0, ["task"])).toEqual({ keys: ["user:1", "tool:2", "  tool:3", "  tool:5", "text:4", "tool:7"], a: "tool:3", c: "tool:5" });
  expect(of(0, ["task", "b"])).toEqual({ keys: ["user:1", "tool:2", "  tool:3", "  tool:5", "  tool:6", "text:4", "tool:7"], a: "tool:3", c: "tool:6" });
  expect(of(2, [])).toEqual({ keys: ["tool:3", "text:4", "calls:tool:5"], a: "tool:3", c: "calls:tool:5" });
});

test("A119 property: going on from where nothing changed lays out what starting over does, as events stream in, turns start and end, rows are dropped and read back and lines and calls are opened and closed; rows can be dropped down to the same event, and no more is kept than of the rows held, a time not shown only of the turn that runs", async () => {
  const seen = counts("rows were dropped", "rows were read back", "a call read back holds one that holds others", "some rows could go", "went on", "went on in a thread with subagents", "went on from the start of a turn", "went on past an open line", "went on in a run longer than a span", "started over", "a time not shown while its turn is taken to run", "the same in a thread without turn numbers", "went on from inside its turn meanwhile");
  await forAll(200, (rng, log) => {
    const all = told(rng, rng.bool() ? family(rng, 4) : thread(rng, rng.int(20, 170), rng.pick([1, SPAN - 60])));
    const cache = new BlockCache();
    const drawing = new RowCache();
    const [quick, full] = [new Lines(), new Lines()];
    const inner = quick as unknown as { resume: (...a: unknown[]) => { row: number } | undefined };
    const resume = inner.resume.bind(quick);
    const went: ({ row: number } | undefined)[] = [];
    inner.resume = (...a) => (went.push(resume(...a)), went.at(-1));
    let [drawn, lo]: [readonly Row[], number] = [[], 0];
    const toggles = new Toggles();
    let head = NO_HEAD;
    for (let hi = 1; hi <= all.length; hi++) {
      const was = lo;
      if (hi - lo > 40 && rng.int(0, 30) === 0) lo += 20;
      else if (lo > 0 && rng.int(0, 10) === 0) lo = Math.max(0, lo - rng.int(1, 30));
      if (lo !== was) head = headAfter(NO_HEAD, all.slice(0, lo));
      const events = all.slice(lo, hi);
      const list = cache.update(events, head);
      drawn = drawing.update(list, cache.grown, head);
      const running = rng.int(0, 15) > 0;
      const now = { events, running, turn: head.turn, ...toggles.asked() };
      const a = quick.lay(drawn, now, drawing.delta);
      (full as unknown as { prior: null }).prior = null;
      const b = full.lay(drawn, now);
      const from = went.at(-1);
      log.push(`${lo}-${hi} ${running} from ${from?.row}`);
      const plain = (l: typeof a) => JSON.stringify([l.lines, l.latest, [...l.answers], [...l.under].sort(), [...l.below].sort(), [...l.home()].sort()]);
      expect(plain(a) === plain(b)).toBe(true);
      expect(remembered(quick)).toEqual(remembered(full));
      const beside = remembered(quick).length - a.lines.filter((l) => l.type === "worked").length;
      expect(beside >= 0 && beside <= (running ? 1 : 0)).toBe(true);
      seen.saw("a time not shown while its turn is taken to run", beside && head.turn !== null);
      seen.saw("went on from inside its turn meanwhile", beside && from && from.row > drawn.findLastIndex(isOpener) + 1);
      seen.saw("the same in a thread without turn numbers", beside && !events.some((e) => e.type === "user" && e.turn !== undefined) && head.turn === null);
      const at = rng.int(0, drawn.length - 1);
      const cut = (l: typeof a) => trimAt(list, drawn, flat(drawn, l.lines, l.home().get(drawn[at]?.key) ?? 0));
      expect(cut(a)).toBe(cut(b));
      seen.saw("some rows could go", cut(a) !== null);
      const calls = drawn.filter((r): r is Call => r.type === "tool");
      const { nest, names, kept } = quick as unknown as { nest: { ids: Map<string, unknown[]>; starters: Map<string, string> } | null; names: Map<string, string>; kept: Map<string, unknown> };
      if (nest) {
        const own = new Map<string, number>();
        for (const c of calls) own.set(c.tool.id, (own.get(c.tool.id) ?? 0) + 1);
        const started = new Set([...a.inside.values()].flatMap((kids) => kids.calls.map((c) => c.key)));
        expect([nest.ids.size, [...nest.ids].every(([id, list]) => list.length === own.get(id))]).toEqual([own.size, true]);
        expect([nest.starters.size, [...nest.starters.keys()].every((k) => started.has(k))]).toEqual([started.size, true]);
      }
      const [held, laid] = [new Set(calls.map((c) => c.key)), new Set(a.lines.map((l) => l.key))];
      expect([[...names.keys()].every((k) => held.has(k)), [...kept.keys()].every((k) => laid.has(k))]).toEqual([true, true]);
      seen.saw("rows were dropped", lo > was);
      seen.saw("rows were read back", lo < was);
      seen.saw("a call read back holds one that holds others", lo < was && calls.some((c) => c.first <= was && (a.inside.get(c.key)?.calls ?? []).some((k) => a.inside.has(k.key))));
      expect(a.latest).toBe(a.lines.findLastIndex((l) => l.type !== "calls" && l.type !== "worked" && isOpener(l)));
      const row = from?.row ?? 0;
      seen.saw("went on from the start of a turn", row > 0 && row < drawn.length && isOpener(drawn[row]));
      for (const l of a.lines) if (l.type === "tool") expect(failures(a.inside, l)).toBe(failed(under(b.inside, l)));
      seen.saw(from ? "went on" : "started over", true);
      seen.saw("went on in a thread with subagents", row > 0 && a.inside.size);
      seen.saw("went on past an open line", row > 0 && a.lines.some((l) => isCalls(l) && l.open && l.calls[0].first < startSeq(drawn[row - 1] as Block)));
      seen.saw("went on in a run longer than a span", row > 0 && drawn[row - 1].type === "tool");
      if (rng.int(0, 12) === 0) {
        const line = rng.pick(a.lines);
        if (isCalls(line)) toggles.toggleLine(line, line.calls.flatMap((c) => under(b.inside, c)));
        else if (line.type === "tool" && !toggles.shows(line)) {
          toggles.pin(line);
          toggles.opened(toggles.keyFor(line));
        }
      }
    }
  });
  seen.all();
}, 60_000);

test("T230 property: whatever line stands at the top, the event read there is one of its own turn: its own, a line of calls' first, and for a changes card or a turn's time the one shown before it", async () => {
  const seen = counts("user", "retry", "text", "thought", "tool", "consult", "plan", "done", "error", "asked", "calls", "worked", "changes");
  await forAll(400, (rng) => {
    const events: ThreadEvent[] = [];
    const push = (e: object) => events.push({ seq: events.length + 1, at: (events.length + 1) * 700, ...e } as ThreadEvent);
    for (let turn = 1; turn <= 6; turn++) {
      push(rng.bool() ? { type: "user", text: "u", turn } : { type: "status", status: "running", turn });
      for (let n = rng.int(1, 12); n > 0; n--) {
        const id = `c${events.length}`;
        push(rng.pick<object>([{ type: "tool", id, title: id, kind: "read", status: "completed" }, { type: "tool", id, title: id, kind: "read", status: "completed" }, { type: "text", text: "t" }, { type: "thought", text: "t" }, { type: "consult", role: "r", ms: 5 }, { type: "plan", steps: [] }, { type: "error", message: "no" }, { type: "status", status: "done" }, { type: "permission", id, options: [], questions: [] }]));
        if (events.at(-1)!.type === "permission") push({ type: "permission", id, outcome: "cancelled" });
      }
    }
    const turnOf = (seq: number) => events.findLast((e) => e.seq <= seq && (e.type === "user" || e.type === "status") && e.turn != null)!;
    const cut = rng.bool() ? 0 : rng.int(0, events.length - 1);
    const held = events.slice(cut);
    const head = headAfter(NO_HEAD, events.slice(0, cut));
    const { lines } = new Lines().lay(rows(blocks(held, head), [], head), { events: held, running: false, ...CLOSED });
    for (const [k, line] of lines.entries()) {
      const at = seqAt(lines, k)!;
      const after = lines.slice(k + 1).find((l) => l.type === "user" || l.type === "retry") as Block | undefined;
      const own = turnOf(after ? startSeq(after) - 1 : events.length);
      const want = line.type === "changes" ? (own as { turn: number }).turn : (turnOf(line.type === "user" || line.type === "retry" ? startSeq(line) : after ? startSeq(after) - 1 : events.length) as { turn: number }).turn;
      expect([line.key, (turnOf(at) as { turn: number }).turn]).toEqual([line.key, want]);
      if (line.type === "changes") expect(line.turn).toBe(want);
      if (line.type !== "calls" && line.type !== "worked" && line.type !== "changes") expect(at).toBe(startSeq(line));
      seen.saw(line.type, true);
    }
  });
  seen.all();
});

/** Turns of calls whose ids come again in each turn, some made under another, which may end before those under it do; all end before their turn does. */
function family(rng: Rng, turns: number): ThreadEvent[] {
  const out: ThreadEvent[] = [];
  const push = (e: object) => out.push({ seq: out.length + 1, at: 0, ...e } as ThreadEvent);
  for (let turn = 1; turn <= turns; turn++) {
    push({ type: "user", text: "u", turn });
    let made = 0;
    const open: number[] = [];
    const end = () => push({ type: "tool", id: `c${open.splice(rng.int(0, open.length - 1), 1)[0]}`, status: rng.int(0, 2) ? "completed" : "failed" });
    for (let n = rng.int(4, 24); n > 0; n--) {
      const kind = rng.int(0, 9);
      if (kind < 6) {
        push({ type: "tool", id: `c${made}`, title: `c${made}`, kind: "read", status: "in_progress", ...(made && rng.int(0, 2) === 0 ? { parent: `c${rng.int(0, made - 1)}` } : {}) });
        open.push(made++);
      } else if (kind < 9 && open.length) end();
      else if (kind === 9) push({ type: "text", text: "t" });
    }
    while (open.length) end();
  }
  return out;
}

test("A119 property: whatever streams in, is dropped and is read back, what the user opened stays open until it or what holds it is closed, and a call that runs shows while one that failed is counted where it is hidden, also under a subagent's call that ended and when ids come again in a later turn", async () => {
  const seen = counts("a call the user opened shows", "it is under a closed call", "it was dropped and read back", "an open line dropped whole is open when read back", "a line closed beside a call of the same id left open", "a running call under an ended one", "a hidden failure under a call", "a hidden failure under a call in a line");
  await forAll(500, (rng, log) => {
    const all = family(rng, 3);
    const turnAt = (seq: number) => all.findLastIndex((e) => e.seq <= seq && e.type === "user");
    const folds = new Lines();
    const toggles = new Toggles();
    /** By the seqs their calls began at: the calls and the calls of lines the user opened, and those of them once out of what is held. */
    const [mine, lined, away] = [new Set<number>(), new Set<number>(), new Set<number>()];
    let [lo, hi] = [0, rng.int(5, 20)];
    for (let step = 0; step < 40; step++) {
      const op = rng.int(0, 5);
      if (op < 2) hi = Math.min(all.length, hi + rng.int(1, 6));
      if (op === 2) lo = Math.max(0, lo - rng.int(1, 30));
      if (op === 3) lo = Math.min(hi - 1, lo + rng.int(1, 30));
      const events = all.slice(lo, hi);
      const head = headAfter(NO_HEAD, all.slice(0, lo));
      const list = rows(blocks(events, head), [], head);
      const calls = list.filter((r): r is Call => r.type === "tool");
      const running = hi < all.length;
      const { lines, inside } = folds.lay(list, { events, running, ...toggles.asked() });
      log.push(`${lo}-${hi}`);
      /** The held calls under `call`, told from the events alone. */
      const below = (call: Call): Call[] => calls.filter((c) => c.tool.parent === call.tool.id && c.first > call.first && turnAt(c.first) === turnAt(call.first)).flatMap((c) => [c, ...below(c)]);
      const shown = new Set(lines.map((l) => l.key));
      for (const c of calls) {
        if (mine.has(c.first)) {
          expect([c.first, shown.has(c.key), toggles.shows(c)]).toEqual([c.first, true, true]);
          seen.saw("a call the user opened shows", true);
          seen.saw("it is under a closed call", calls.some((p) => !toggles.shows(p) && below(p).includes(c)));
          seen.saw("it was dropped and read back", away.has(c.first));
        }
        if (!ENDED.has(c.tool.status)) {
          expect([c.first, shown.has(c.key)]).toEqual([c.first, true]);
          seen.saw("a running call under an ended one", calls.some((p) => ENDED.has(p.tool.status) && !toggles.shows(p) && below(p).includes(c)));
        }
      }
      for (const l of lines) {
        if (isCalls(l)) {
          expect([l.key, l.open]).toEqual([l.key, l.calls.some((c) => lined.has(c.first))]);
          if (l.open) seen.saw("an open line dropped whole is open when read back", l.calls.filter((c) => lined.has(c.first)).every((c) => away.has(c.first)));
          const nested = failed(l.calls.flatMap(below));
          expect([l.key, l.failed]).toEqual([l.key, failed(l.calls) + nested]);
          seen.saw("a hidden failure under a call in a line", !l.open && nested > 0);
          if (l.open) for (const c of l.calls) lined.add(c.first);
        } else if (l.type === "tool") {
          const n = failed(below(l));
          expect([l.key, failures(inside, l)]).toEqual([l.key, n]);
          seen.saw("a hidden failure under a call", n > 0 && !toggles.shows(l));
        }
      }
      for (const n of [...mine, ...lined]) if (!calls.some((c) => c.first === n)) away.add(n);
      const line = lines.filter((l) => isCalls(l) || l.type === "tool");
      if (!line.length || rng.int(0, 2)) continue;
      const l = rng.pick(line) as Calls | Call;
      log.push(`press ${l.key}`);
      const forget = (list: readonly Call[]) => list.forEach((c) => mine.delete(c.first));
      if (isCalls(l)) {
        toggles.toggleLine(l, l.calls.flatMap((c) => under(inside, c)));
        if (l.open) {
          forget([...l.calls, ...l.calls.flatMap(below)]);
          for (const c of l.calls) lined.delete(c.first);
          seen.saw("a line closed beside a call of the same id left open", calls.some((c) => mine.has(c.first) && toggles.shows(c) && l.calls.some((x) => x.tool.id === c.tool.id)));
        } else for (const c of l.calls) lined.add(c.first);
      } else if (toggles.shows(l)) {
        // As the row does once its details faded.
        toggles.set("open", toggles.keyFor(l), false);
        toggles.shut(under(inside, l));
        forget([l, ...below(l)]);
      } else {
        toggles.pin(l);
        toggles.opened(toggles.keyFor(l));
        mine.add(l.first);
      }
    }
  });
  seen.all();
}, 60_000);

test("I59 property: rows dropped above any line leave it and every line below as they were, with calls a subagent made under the call that started it, open or closed, at any depth", async () => {
  const seen = counts("rows were dropped", "the line stands among the calls of an open one", "they are of a call under another", "the cut was kept above a closed call for what it holds", "the line stands among calls listed after a folded line");
  await forAll(1200, (rng, log) => {
    const all = family(rng, 3);
    const list = blocks(all);
    const drawn = rows(list);
    const calls = drawn.filter((r): r is Call => r.type === "tool");
    const toggles = new Toggles();
    for (const c of calls) if (calls.some((x) => x.tool.parent === c.tool.id) && rng.int(0, 2)) {
      toggles.pin(c);
      toggles.opened(toggles.keyFor(c));
    }
    const folds = new Lines();
    const { lines, inside, under: listed } = folds.lay(drawn, { events: all, running: false, ...toggles.asked() });
    const at = rng.int(0, lines.length - 1);
    const own = seqAt(lines, at)!;
    const seq = trimAt(list, drawn, flat(drawn, lines, at));
    log.push(`line ${lines[at].key}, drop before ${seq}`, JSON.stringify(all.map((e) => ("id" in e ? [e.seq, e.id, "parent" in e ? e.parent : ""] : e.type))));
    if (seq === null) return;
    const left = all.slice(seq - 1);
    const head = headAfter(NO_HEAD, all.slice(0, seq - 1));
    const after = folds.lay(rows(blocks(left, head), [], head), { events: left, running: false, ...toggles.asked() });
    const keys = (of: typeof lines) => of.map((l) => l.key);
    const nested = (ls: typeof lines, u: ReadonlySet<string>) => ls.map((l) => u.has(l.key));
    const stays = lines.slice(at).filter((l) => l.type !== "worked");
    const now = after.lines.filter((l) => l.type !== "worked").slice(-stays.length);
    expect(keys(now)).toEqual(keys(stays));
    expect(nested(now, after.under)).toEqual(nested(stays, listed));
    seen.saw("rows were dropped", seq > 1);
    const line = lines[at];
    const starter = line.type === "tool" ? calls.find((c) => under(inside, c).includes(line)) : undefined;
    seen.saw("the line stands among the calls of an open one", starter);
    seen.saw("they are of a call under another", line.type === "tool" && calls.filter((c) => under(inside, c).includes(line)).length > 1);
    seen.saw("the line stands among calls listed after a folded line", line.type === "tool" && lines.some((l, i) => isCalls(l) && i < at && lines.slice(i + 1, at).every((x) => x.type === "tool")));
    seen.saw("the cut was kept above a closed call for what it holds", calls.some((c) => !toggles.shows(c) && c.first >= seq && c.first < own && under(inside, c).some((x) => x.last > own)));
  });
  seen.all();
}, 60_000);
