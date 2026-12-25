import { expect, open, test } from "nsh/test";
import { BlockCache, RowCache } from "./model";
import { Lines, USED, type Worked } from "./lines";
import { headAfter, NO_HEAD } from "../net/core";
import { checked } from "../net/shapes";
import { forAll, type Rng } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally } from "../tally";

const CLOSED = { state: 0, details: 0, pinned: () => [], opened: () => false, keep: () => {}, apart: () => false, shows: () => false };
const DETAIL = USED.filter((k) => k !== "tokens");

/** The times `lines` remembers, shown or not. */
const remembered = (lines: Lines) => [...lines["kept"].values(), lines["aside"]].flatMap((l) => (l?.type === "worked" ? [JSON.stringify([l.key, l.start, l.ms, l.used])] : [])).sort();

type Turn = { start: ThreadEvent; end: number; answer: number; usage: ThreadEvent | null; told: boolean };

/** Finished turns, with or without numbers, with a call and an answer each, a message that joined or a consult told late among their last events, and where each begins, ends and tells its usage. */
function thread(rng: Rng, numbered: boolean) {
  const [events, turns]: [ThreadEvent[], Map<string, Turn>] = [[], new Map()];
  const push = (e: Record<string, unknown>) => {
    events.push({ seq: events.length + 1, at: events.length * 2_000, ...e, ...(numbered ? null : { turn: undefined }) } as ThreadEvent);
    return events[events.length - 1];
  };
  for (let turn = 1, n = rng.int(1, 5); turn <= n; turn++) {
    const late = () => {
      if (rng.int(0, 2) === 0) push(rng.bool() ? { type: "user", text: "joined", turn, joined: true } : { type: "consult", role: "r", ms: 5 });
    };
    const start = push(numbered && turn > 1 && rng.bool() ? { type: "status", status: "running", turn } : { type: "user", text: "u", turn });
    for (let calls = rng.int(1, 6); calls > 0; calls--) push({ type: "tool", id: `c${events.length}`, title: "c", kind: "read", status: "completed" });
    const answer = push({ type: "text", text: "t" }).seq;
    late();
    const kind = rng.pick(["none", "total", "detail", "detail"] as const);
    const counts = DETAIL.filter(() => rng.bool()).map((k) => [k, rng.pick([0, 7, 2 ** 53])] as const);
    const usage = kind === "none" ? null : push({ type: "usage", tokens: rng.int(0, 99), ...(kind === "detail" ? Object.fromEntries(counts) : {}) });
    late();
    if (rng.bool()) push({ type: "error", message: "e" });
    const end = push({ type: "status", status: "waiting" }).seq;
    turns.set(`worked:${turn}`, { start, end, answer, usage, told: kind === "detail" && counts.length > 0 });
  }
  return { events: checked(events), turns };
}

test("T229 property: a finished turn's time, under one key, runs from its start to its last event read and holds its usage once that is read where it tells more than a total, however the session's status and its events come apart, with the start dropped meanwhile and read back; what is remembered of a turn goes with its last row", async () => {
  const seen = tally("told apart", "none told", "status before the usage", "usage read after the start was dropped", "longer once the start was dropped", "kept once its start was dropped", "read back", "with a late row", "back after its turn was taken to run", "beside a later turn after that", "in a thread without turn numbers");
  await forAll(600, (rng, log) => {
    const numbered = rng.int(0, 3) > 0;
    const { events: all, turns } = thread(rng, numbered);
    const [cache, drawing, folds, over] = [new BlockCache(), new RowCache(), new Lines(), new Lines()];
    let [lo, hi] = [0, rng.int(1, all.length)];
    /** The last time shown of each turn a row is held of, and those since taken to run. */
    const [known, hidden] = [new Map<string, Worked>(), new Set<string>()];
    for (let step = 0; step < 14; step++) {
      const op = rng.pick(["append", "append", "drop", "page"] as const);
      const was = lo;
      if (op === "append") hi = Math.min(all.length, hi + rng.int(1, 8));
      if (op === "drop") lo = Math.min(hi - 1, lo + rng.int(0, 6));
      if (op === "page") lo = Math.max(0, lo - rng.int(1, 8));
      const events = all.slice(lo, hi);
      const running = rng.int(0, 3) === 0;
      log.push(`${op} ${lo}-${hi}${running ? " running" : ""}`);
      const head = headAfter(NO_HEAD, all.slice(0, lo));
      const drawn = drawing.update(cache.update(events, head), cache.grown, head);
      const now = { events, running, turn: head.turn, ...CLOSED };
      const { lines } = folds.lay(drawn, now, drawing.delta);
      over["prior"] = null;
      expect(over.lay(drawn, now).lines).toEqual(lines);
      expect(remembered(folds)).toEqual(remembered(over));
      const rowed = [...turns.values()].filter(({ start, end }) => events.some((e) => e.seq >= start.seq && e.seq <= end));
      expect(remembered(folds).length <= rowed.length).toBe(true);
      seen.saw("in a thread without turn numbers", !numbered && lines.some((l) => l.type === "worked" && l.used));
      if (!numbered) continue;
      const times = new Map(lines.flatMap((l) => (l.type === "worked" ? [[l.key, l] as const] : [])));
      for (const [key, { start, end, answer, usage, told }] of turns) {
        const time = times.get(key);
        const held = start.seq > lo;
        const reads = events.filter((e) => e.seq > start.seq && e.seq <= end);
        const live = running && end >= hi;
        // Shown while its start is held with a call, and from then on as long as a row of it is.
        const row = reads.some((e) => ["tool", "text", "consult", "user", "error"].includes(e.type));
        if (!row) known.delete(key), hidden.delete(key);
        if (!live && row && ((held && reads.some((e) => e.type === "tool")) || known.has(key))) expect([key, time !== undefined]).toEqual([key, true]);
        if (live && known.has(key)) hidden.add(key);
        if (!time) continue;
        expect(time.ms).toBe(reads[reads.length - 1].at - start.at);
        const got = told && usage!.seq <= hi;
        expect([key, time.used]).toEqual([key, got ? usage : null]);
        const prior = known.get(key);
        known.set(key, time);
        seen.saw("back after its turn was taken to run", !held && hidden.has(key));
        seen.saw("beside a later turn after that", !held && hidden.delete(key) && hi > end);
        seen.saw("told apart", time.used);
        seen.saw("none told", !time.used && hi >= end);
        seen.saw("status before the usage", told && !time.used);
        seen.saw("usage read after the start was dropped", !held && prior && !prior.used && time.used);
        seen.saw("longer once the start was dropped", !held && prior && prior.ms < time.ms);
        seen.saw("kept once its start was dropped", !held && prior);
        seen.saw("read back", op === "page" && lo < was && held && start.seq <= was);
        seen.saw("with a late row", prior && op === "append" && reads.some((e) => e.seq > answer && (e.type === "consult" || e.type === "user")));
      }
      expect([...times.keys()].filter((k) => !turns.has(k))).toEqual([]);
    }
  });
  seen.all();
});

test("T229: the tokens of a turn stay listed as a consult and a joined message are told late, its start is dropped and read back; another turn's stay closed", async () => {
  const app = await open("./Usage.props.fixture.tsx", { width: 900, height: 700, platform: "windows" });
  const all = [
    { type: "user", text: "one", turn: 1 }, { type: "tool", id: "a", title: "a", kind: "read", status: "completed" }, { type: "text", text: "first" }, { type: "usage", tokens: 11, input: 5, output: 6 }, { type: "status", status: "waiting" },
    { type: "user", text: "two", turn: 2 }, { type: "tool", id: "b", title: "b", kind: "read", status: "completed" }, { type: "tool", id: "c", title: "c", kind: "edit", status: "completed" }, { type: "text", text: "second" }, { type: "usage", tokens: 22, input: 10, output: 12 }, { type: "status", status: "waiting" },
    { type: "consult", role: "reviewer", ms: 5 }, { type: "user", text: "and this", turn: 2, joined: true },
  ].map((e, i) => ({ seq: i + 1, at: i * 1_000, ...e })) as ThreadEvent[];
  const listed = () => app.texts().filter((x) => x.startsWith("Total "));
  await app.host.send("push", all.slice(0, 11));
  await app.press("text:Worked for 5s");
  await app.waitUntil(() => listed().length > 0);
  expect(listed()).toEqual(["Total 22"]);
  const stays = async (event: string, data: unknown, row: string, shows: boolean) => {
    await app.host.send(event, data);
    await app.waitUntil(() => app.shows(`text:${row}`) === shows);
    expect([event, row, listed()]).toEqual([event, row, ["Total 22"]]);
  };
  await stays("push", [all[11]], "Asked reviewer · 0s", true);
  await stays("push", [all[12]], "and this", true);
  await stays("trim", 7, "two", false);
  await stays("before", all.slice(0, 6), "two", true);
  expect(app.shows("text:first")).toBe(true);
});

test("T229: a usage of a total alone, as an older Core writes it, and one with any of its counts are taken; a count that is no number is refused", () => {
  const usage = { seq: 1, at: 1, type: "usage", tokens: 9 };
  for (let mask = 0; mask < 2 ** DETAIL.length; mask++) {
    const event = { ...usage, ...Object.fromEntries(DETAIL.filter((_, i) => mask & (1 << i)).map((k) => [k, 3])) };
    expect(checked([event])).toEqual([event as ThreadEvent]);
  }
  for (const k of USED) for (const bad of ["3", null, NaN]) expect(() => checked([{ ...usage, [k]: bad }])).toThrow("malformed event");
});

test("T229: pressing a finished turn's time lists the tokens it used, grouped as the context's are, a zero the agent sent too, and pressing it again closes them, on a phone 320 wide too", async () => {
  for (const view of [{ width: 900, height: 700, platform: "windows" }, { width: 320, height: 700, platform: "ios" }] as const) {
    const app = await open("./Flow.fixture.tsx", { ...view, storage: { scenario: "work" } });
    const [key, counts] = ["id:use:worked:text:8", "id:used:worked:text:8"];
    await app.waitFor(key);
    expect(app.accessibility(key)).toMatchObject({ role: "button", expanded: false });
    expect(app.shows(counts)).toBe(false);
    await app.press(key);
    await app.waitFor(counts);
    expect(app.accessibility(key)!.expanded).toBe(true);
    for (const n of ["12", "968,957", "267,011", "13,774", "0", "1,249,754"]) expect([n, app.texts().some((x) => x.endsWith(` ${n}`))]).toEqual([n, true]);
    const box = app.layout(counts)!;
    expect([box.x >= 0, box.x + box.width <= view.width]).toEqual([true, true]);
    await app.press(key);
    await app.waitUntil(() => !app.shows(counts));
  }
});
