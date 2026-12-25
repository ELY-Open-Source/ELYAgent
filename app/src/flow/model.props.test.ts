import { expect, test } from "nsh/test";
import { headAfter, NO_HEAD } from "../net/core";
import { forAll, type Rng } from "../prop";
import { tally } from "../tally";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { BlockCache, blocks, clip, CLIP_CHARS, CLIP_LINES, DIFF_CELLS, DIFF_LINES, isOpener, RowCache, rows, toolFacts, toolTitle, toolView, trimAt, type Block, type Row } from "./model";

/** A thread of random events: user messages open numbered turns (or none, as in old threads), a running status may open a retry turn; a call's first event has a title, or a request for permission with one comes first; its updates have none, also those that come in a later turn. */
function thread(rng: Rng, n: number): ThreadEvent[] {
  const out: ThreadEvent[] = [];
  const numbered = rng.int(0, 3) > 0;
  let turn = 0;
  let now: number | null = null;
  let asking: string | null = null;
  const called = new Set<string>();
  const ever = new Set<string>();
  const requested = new Set<string>();
  for (let seq = 1; seq <= n; seq++) {
    const at = seq * 10;
    const kind = rng.int(0, 10);
    let e: Record<string, unknown>;
    if (kind === 0 && numbered && now === turn && rng.bool()) e = { type: "user", text: `joined ${seq}`, turn, joined: true };
    else if (kind === 10) {
      e = asking ? { type: "permission", id: asking, outcome: rng.pick([{ chosen: "accept" }, "cancelled"]), answers: [{ id: "q", text: "yes" }] } : { type: "permission", id: `f${seq}`, options: [], tool: { id: "", title: "sure?" }, questions: [{ id: "q", kind: "text", text: "sure?" }] };
      asking = asking ? null : `f${seq}`;
    } else if (kind === 0) e = { type: "user", text: `u${seq}`, ...(numbered ? { turn: ++turn } : {}) };
    else if (kind <= 2) e = { type: "text", text: rng.pick(["a", " ", "b\n"]) };
    else if (kind === 3) e = { type: "thought", text: "t" };
    else if (kind <= 5) {
      const id = rng.pick(["x", "y", "z"]);
      const names = requested.has(id) || (!called.has(id) && (!ever.has(id) || rng.bool()));
      const asks = names && !requested.has(id) && rng.int(0, 3) === 0;
      const tool = { id, ...(names ? { title: `${asks ? "ask" : "call"} ${id} ${seq}`, input: { n: seq } } : {}), kind: rng.pick(["edit", "read", "execute"]), status: rng.pick(["pending", "completed", "failed"]) };
      requested.delete(id);
      if (asks && rng.bool()) requested.add(id);
      e = asks ? { type: "permission", id: `p${seq}`, tool: { ...tool, status: "pending" }, options: [] } : { type: "tool", ...tool };
      if (names) called.add(id);
      ever.add(id);
    }
    else if (kind === 6) e = { type: "consult", role: "r", ms: 5 };
    else if (kind === 7) e = { type: "plan", steps: [{ content: `p${seq}`, status: "pending" }] };
    else if (kind === 8) e = rng.bool() || !numbered ? { type: "status", status: "done" } : { type: "status", status: "running", turn: rng.bool() ? turn : ++turn };
    else e = { type: "error", message: "boom" };
    if ((e.type === "user" && !e.joined) || (e.status === "running" && e.turn !== now)) {
      now = (e.turn as number | undefined) ?? null;
      called.clear();
    }
    out.push({ seq, at, ...e } as ThreadEvent);
  }
  return out;
}

const keyOf = (r: Row | Block) => r.key;

test("I59 property: BlockCache over any appends, prepends and trims equals blocks of the events held", async () => {
  await forAll(400, (rng, log) => {
    const all = thread(rng, rng.int(1, 60));
    const cache = new BlockCache();
    let lo = rng.int(0, all.length - 1);
    let hi = lo + 1;
    let view = all.slice(lo, hi);
    let head = NO_HEAD;
    for (let step = 0; step < 25; step++) {
      const op = rng.int(0, 3);
      if (op === 0 && hi < all.length) {
        hi = rng.int(hi + 1, Math.min(all.length, hi + 5));
        view = [...view, ...all.slice(view.length + lo, hi)];
        log.push(`append to ${hi}`);
      } else if (op === 1 && lo > 0) {
        lo = rng.int(Math.max(0, lo - 5), lo - 1);
        view = [...all.slice(lo, lo + (hi - lo) - view.length), ...view];
        head = NO_HEAD;
        log.push(`prepend from ${lo}`);
      } else if (op === 2) {
        const n = rng.int(0, view.length - 1);
        head = headAfter(head, view.slice(0, n));
        view = view.slice(n);
        lo += n;
        log.push(`trim to ${lo}`);
      } else {
        log.push("same");
      }
      expect(cache.update(view, head)).toEqual(blocks(view, head));
      const said = view.findLast((e) => e.type === "status");
      expect(cache.status).toBe(said?.type === "status" ? said.status : head.status);
    }
  });
});

test("I59 property: rows laid out on from the last ones are those of the whole list laid out anew, and as many of them at the start stay as it tells", async () => {
  const seen = tally("went on", "went on with the turn's start dropped", "went on past a plan", "a plan moved", "a call far up changed", "laid out anew");
  await forAll(1500, (rng, log) => {
    const all = thread(rng, rng.int(5, 90));
    const cache = new BlockCache();
    const cached = new RowCache();
    let [lo, hi, head] = [0, 0, NO_HEAD];
    let whole: Row[] = [];
    while (hi < all.length) {
      hi = Math.min(all.length, hi + rng.pick([1, 1, 2, 7]));
      if (hi - lo > 20 && rng.int(0, 12) === 0) [lo, head] = [lo + 10, headAfter(head, all.slice(lo, lo + 10))];
      const list = cache.update(all.slice(lo, hi), head);
      const was = cached.rows;
      whole = rows(list, whole, head);
      const now = cached.update(list, cache.grown, head);
      log.push(`${lo}-${hi}`);
      expect(JSON.stringify(now)).toBe(JSON.stringify(whole));
      const { from, same } = cached.delta;
      expect([from === was, now.slice(0, same).every((r, i) => r === was[i])]).toEqual([true, true]);
      expect(cached.cards).toEqual(now.filter((r) => r.type === "changes"));
      const on = cache.grown !== null && cached.on;
      seen.saw(on ? "went on" : "laid out anew", true);
      seen.saw("went on with the turn's start dropped", on && !now.some(isOpener));
      seen.saw("went on past a plan", on && now.slice(0, same).some((r, i) => r.type === "plan" && !now.slice(i).some(isOpener)));
      seen.saw("a plan moved", on && was.findLastIndex((r) => r.type === "plan") >= 0 && was.findLastIndex((r) => r.type === "plan") < now.findLastIndex((r) => r.type === "plan"));
      seen.saw("a call far up changed", on && same < was.length - 4);
    }
  });
  seen.all();
});

test("I59 property: dropping the events before trimAt leaves the shown row asked about and every row below it as they were", async () => {
  let cuts = 0;
  await forAll(3000, (rng, log) => {
    const all = thread(rng, rng.int(1, 80));
    const list = blocks(all);
    const shown = rows(list).filter((r) => r.type !== "changes" || rng.bool());
    const k = rng.int(0, shown.length - 1);
    const seq = trimAt(list, shown, k);
    log.push(`row ${k} of ${shown.length}, trim before ${seq}`);
    if (seq === null) return;
    cuts++;
    const head = headAfter(NO_HEAD, all.slice(0, seq - 1));
    const left = rows(blocks(all.slice(seq - 1), head), [], head).filter((r) => r.type !== "changes" || shown.some((s) => s.key === r.key));
    expect(left.slice(left.length - (shown.length - k))).toEqual(shown.slice(k));
  });
  expect(cuts > 600).toBe(true);
});

test("I59 property (B754): after rows were dropped anywhere, whatever comes later leaves the rows from there on as in the thread with nothing dropped, and no row is a call without a title", async () => {
  const met = { cut: 0, late: 0, "late in a later turn": 0, "asked first": 0, "plan below the cut": 0, "named again once dropped": 0 };
  await forAll(4000, (rng, log) => {
    const all = thread(rng, rng.int(2, 80));
    const at = rng.int(1, all.length - 1);
    const early = blocks(all.slice(0, at));
    const shown = rows(early);
    const seq = trimAt(early, shown, rng.int(0, shown.length - 1));
    log.push(`trim before ${seq} at ${at}`, JSON.stringify(all));
    if (seq === null) return;
    met.cut++;
    const head = headAfter(NO_HEAD, all.slice(0, seq - 1));
    const cache = new BlockCache();
    cache.update(all.slice(seq - 1, at), head);
    const left = rows(cache.update(all.slice(seq - 1), head), [], head);
    const whole = rows(blocks(all));
    const start = left.findIndex((r) => r.type !== "plan" && r.type !== "changes" && whole.some((w) => w.key === r.key));
    const from = start < 0 ? -1 : whole.findIndex((r) => r.key === left[start].key);
    // A call dropped before it ended and then named again shows by itself until its page is back; the plan stands after it.
    const alone = left.filter((r) => r.type === "tool" && !whole.some((w) => w.key === r.key)) as Extract<Row, { type: "tool" }>[];
    for (const r of alone) expect(whole.some((w) => w.type === "tool" && w.tool.id === r.tool.id && w.first < seq && w.last >= r.last)).toBe(true);
    const rest = (list: Row[]) => (alone.length ? list.filter((r) => r.type !== "plan" && !alone.includes(r as (typeof alone)[number])).map((r) => ("called" in r ? { ...r, called: undefined } : r)).map((r) => JSON.stringify(r)) : list);
    if (alone.length) met["named again once dropped"]++;
    if (from >= 0) expect(rest(left.slice(start))).toEqual(rest(whole.slice(from)));
    expect(left.filter((r) => r.type === "tool" && r.tool.title == null)).toEqual([]);
    const gone = whole.slice(0, Math.max(from, 0)).flatMap((r) => (r.type === "tool" && r.last > at ? [r] : []));
    if (gone.length) met.late++;
    if (gone.some((r) => all.slice(r.first, r.last).some((e) => e.type === "user"))) met["late in a later turn"]++;
    if (left.some((r) => r.type === "tool" && all[r.first - 1].type === "permission" && r.last > r.first)) met["asked first"]++;
    if (gone.length && whole.slice(from).some((r) => r.type === "plan")) met["plan below the cut"]++;
  });
  for (const [name, n] of Object.entries(met)) expect([name, n > 20]).toEqual([name, true]);
});

test("I59 property: a call's row holds the title, kind, status and input its tool events gave last, over what a request for permission that came first gave; a later request changes none of them; a named event starts a new row only when the call is not there or ended in an earlier turn", async () => {
  const met = { "named after its request": 0, "named again in a later turn before it ended": 0, "new after it ended": 0 };
  await forAll(1500, (rng, log) => {
    const all = thread(rng, rng.int(2, 60));
    log.push(JSON.stringify(all));
    const calls: { first: number; turn: number; asked: boolean; tool: Record<string, unknown> }[] = [];
    let [turn, number] = [0, null as number | null];
    for (const e of all) {
      if ((e.type === "user" && !e.joined) || (e.type === "status" && e.status === "running" && e.turn !== undefined && e.turn !== number)) [turn, number] = [turn + 1, e.turn ?? null];
      const said = e.type === "tool" ? { id: e.id, title: e.title, kind: e.kind, status: e.status, input: e.input } : e.type === "permission" && e.tool && !e.questions ? { ...e.tool } : null;
      if (!said) continue;
      const was = calls.findLast((c) => c.tool.id === said.id);
      const ended = was?.tool.status === "completed" || was?.tool.status === "failed";
      if (said.title && (!was || (was.turn < turn && ended))) {
        if (was) met["new after it ended"]++;
        calls.push({ first: e.seq, turn, asked: e.type === "permission", tool: said });
      } else if (was && e.type === "tool") {
        if (said.title && was.asked) met["named after its request"]++;
        if (said.title && was.turn < turn) met["named again in a later turn before it ended"]++;
        for (const [k, v] of Object.entries(said)) if (v !== undefined) was.tool[k] = v;
      }
    }
    expect(blocks(all).flatMap((b) => (b.type === "tool" ? [[b.first, b.tool]] : []))).toEqual(calls.map((c) => [c.first, c.tool]));
  });
  for (const [name, n] of Object.entries(met)) expect([name, n > 20]).toEqual([name, true]);
});

test("I59 property: as events come, the plan of a turn moves among the rows there only when a new call or thought starts, never back up", async () => {
  const met = { moved: 0, updated: 0 };
  await forAll(1500, (rng, log) => {
    const all = thread(rng, rng.int(2, 60));
    log.push(JSON.stringify(all));
    let was = blocks(all.slice(0, 1));
    for (let n = 2; n <= all.length; n++) {
      const now = blocks(all.slice(0, n));
      const [before, after] = [was, now].map((list) => rows(list).filter((r) => r.type !== "changes").map(keyOf));
      const there = after.filter((key) => before.includes(key));
      const step = now.length > was.length && ["tool", "thought"].includes(now.at(-1)!.type);
      if (!step) expect([n, there]).toEqual([n, before]);
      else for (const [i, key] of before.entries()) if (key.startsWith("plan:")) expect([n, there.indexOf(key) >= i]).toEqual([n, true]);
      if (there.join() !== before.join()) met.moved++;
      if (all[n - 1].type === "tool" && now.length === was.length && now.some((b) => b.type === "plan")) met.updated++;
      was = now;
    }
  });
  for (const [name, n] of Object.entries(met)) expect([name, n > 20]).toEqual([name, true]);
});

/** The changes row each tool call's turn shows, by the seq of the call's latest event (a page may cut a call's updates from its start). */
function changesOf(list: readonly Row[]): Map<number, string> {
  const out = new Map<number, string>();
  let tools: number[] = [];
  for (const r of list) {
    if (r.type === "tool") tools.push(r.last);
    else if (r.type === "changes") for (const k of tools) out.set(k, r.key);
    else if (isOpener(r)) tools = [];
  }
  return out;
}

test("I59 property: a tool call in a page shows its turn's changes row with the whole thread's key iff the page holds an event before the call that gives that turn's number", async () => {
  await forAll(600, (rng, log) => {
    const all = thread(rng, rng.int(1, 60));
    const cut = rng.int(0, all.length - 1);
    log.push(`cut ${cut}`, JSON.stringify(all.map(({ seq, at, ...e }) => e)));
    const events = all.slice(cut);
    const list = blocks(events);
    const page = changesOf(rows(list));
    const first = new Map(list.flatMap((b) => (b.type === "tool" ? [[b.last, b.first] as const] : [])));
    const whole = changesOf(rows(blocks(all)));
    /** A message that joined the turn after the call at `from`, with no start of a turn between. */
    const joins = (e: ThreadEvent, from: number) => e.type === "user" && e.joined && !events.some((x) => x.seq > from && x.seq < e.seq && ((x.type === "user" && !x.joined) || (x.type === "status" && x.status === "running")));
    /** Calls the page cuts in two: what it holds of one may show by itself, in another turn. */
    const split = new Set(blocks(all).flatMap((b) => (b.type === "tool" && b.first < events[0].seq ? [b.last] : [])));
    for (const [tool, key] of whole) {
      if (!first.has(tool) || split.has(tool)) continue;
      const turn = Number(key.slice("changes:".length));
      const numbered = events.some((e) => (e.seq < first.get(tool)! || joins(e, first.get(tool)!)) && (e.type === "user" || (e.type === "status" && e.status === "running")) && e.turn === turn);
      expect([tool, page.get(tool)]).toEqual([tool, numbered ? key : undefined]);
    }
    for (const tool of page.keys()) if (!split.has(tool)) expect([tool, whole.has(tool)]).toEqual([tool, true]);
  });
});

test("I59 property: every block is a row of its own, once and in the order it started, but a turn's plan, which follows its last tool call or thought", async () => {
  await forAll(400, (rng) => {
    const list = blocks(thread(rng, rng.int(1, 60)));
    const out = rows(list).filter((r) => r.type !== "changes");
    const seqOf = (key: string) => Number(key.split(":").at(-1));
    expect(out.map(keyOf).sort()).toEqual(list.filter((b) => b.type !== "asked" || b.ended).map(keyOf).sort());
    const plain = out.filter((r) => r.type !== "plan").map((r) => seqOf(r.key));
    expect(plain).toEqual([...plain].sort((a, b) => a - b));
    out.forEach((r, i) => {
      if (r.type !== "plan") return;
      const end = out.findIndex((x, k) => k > i && isOpener(x));
      expect(out.slice(i + 1, end < 0 ? undefined : end).some((x) => x.type === "tool" || x.type === "thought")).toBe(false);
    });
  });
});

test("I59 property: clip stays within its line and character caps, keeps a head or tail of the lines, counts what it hides and never splits a surrogate pair", async () => {
  await forAll(300, async (rng, log) => {
    await new Promise((done) => setTimeout(done, 0));
    const pieces = ["a", "\u{1F600}", "é", "xy"];
    const count = rng.pick([0, 1, 5, CLIP_LINES - 1, CLIP_LINES, CLIP_LINES + 3]);
    const lines = Array.from({ length: count }, (_, i) => {
      const len = rng.pick([i === count - 1 ? 1 : 0, 1, 10, 300, CLIP_CHARS / 2 - 1, CLIP_CHARS + 1]);
      const piece = rng.pick(pieces);
      return (rng.bool() ? "a" : "") + piece.repeat(Math.ceil(len / piece.length));
    });
    const from = rng.pick(["head", "tail"] as const);
    log.push(`${count} lines, ${from}`);
    const c = clip(lines.join("\n"), from);
    const kept = count === 0 ? [] : c.text.split("\n");
    expect(kept.length <= CLIP_LINES).toBe(true);
    expect(c.text.length <= CLIP_CHARS).toBe(true);
    expect(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(c.text)).toBe(false);
    const order = from === "head" ? lines : [...lines].reverse();
    const got = from === "head" ? kept : [...kept].reverse();
    got.forEach((line, i) => {
      if (i < got.length - 1) expect(line).toBe(order[i]);
      else expect(from === "head" ? order[i].startsWith(line) : order[i].endsWith(line)).toBe(true);
    });
    const whole = got.filter((line, i) => line === order[i]).length;
    expect(c.hidden).toBe(lines.length - whole);
  });
}, 120_000);

test("I59 property: a diff shows as two sides only within its line and cell caps, else as clipped marked text", async () => {
  await forAll(120, (rng, log) => {
    const size = () => rng.pick([0, 3, 998, 999, 1000, 2499, 2500, 4999, 5001]);
    const [b, a] = [size(), size()];
    log.push(`${b} before, ${a} after`);
    const text = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`).join("\n");
    const view = toolView({ id: "t", kind: "edit", content: [{ type: "diff", path: "f", oldText: b ? text(b, "o") : null, newText: text(a, "n") }] });
    if (view.type !== "diff") throw new Error(`not a diff view: ${view.type}`);
    const d = view.diffs[0];
    const fits = b + a <= DIFF_LINES && (b + 1) * (a + 1) <= DIFF_CELLS;
    expect("before" in d).toBe(fits);
    if ("text" in d) expect(d.text.text.split("\n").length <= CLIP_LINES).toBe(true);
  });
}, 60_000);

test("T134 T79 property: a diff too large to compare shows its whole changed stretch, under a unified hunk header whose empty side names the line before", async () => {
  await forAll(30, (rng, log) => {
    const n = rng.int(DIFF_LINES + 1, DIFF_LINES * 2);
    const x = [0, n, rng.int(0, n)][rng.int(0, 2)];
    const y = rng.int(x, Math.min(n, x + 50));
    const k = rng.int(y === x ? 1 : 0, 50);
    log.push(`${n} lines, ${x}..${y} replaced by ${k}`);
    const before = Array.from({ length: n }, (_, i) => `l${i}`);
    const added = Array.from({ length: k }, (_, j) => `r${j}`);
    const after = [...before.slice(0, x), ...added, ...before.slice(y)];
    const view = toolView({ id: "t", kind: "edit", content: [{ type: "diff", path: "f", oldText: before.join("\n"), newText: after.join("\n") }] });
    if (view.type !== "diff" || !("text" in view.diffs[0])) throw new Error("not a text diff");
    const shown = view.diffs[0].text.text.split("\n");
    const at = (count: number) => (count === 0 ? x : x + 1);
    expect(view.diffs[0].text.hidden).toBe(0);
    expect(shown).toEqual([`@@ -${at(y - x)},${y - x} +${at(k)},${k} @@`, ...before.slice(x, y).map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)]);
  });
}, 60_000);

/** The longest common run of lines by the textbook table. */
function lcs(a: string[], b: string[]): number {
  const row = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j];
      row[j] = x === b[j - 1] ? diag + 1 : Math.max(row[j], row[j - 1]);
      diag = up;
    }
  }
  return row[b.length];
}

test("T165 property: an edit's row counts the lines marked removed and added in its diffs as they open, in any file order", async () => {
  await forAll(60, async (rng, log) => {
    await new Promise((r) => setTimeout(r, 0));
    const line = () => rng.pick(["a", "b", "}", " ", `u${rng.int(0, 99)}`]);
    const unique = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
    const file = (): [string[], string[]] => {
      const kind = rng.int(0, 3);
      if (kind === 0) return [Array.from({ length: rng.int(0, 30) }, line), Array.from({ length: rng.int(0, 30) }, line)];
      if (kind === 1) return [unique(rng.int(100, 900)), unique(rng.int(100, 900)).reverse()];
      if (kind === 2) return [Array(rng.int(1, 1200)).fill("a"), ["b", ...Array(rng.int(0, 2600)).fill("a"), "b"]];
      const base = Array.from({ length: rng.int(500, 1200) }, line);
      return [base, base.flatMap((l) => (rng.int(0, 99) === 0 ? rng.pick([[], [line()], [l, line()]]) : [l]))];
    };
    const files = Array.from({ length: rng.int(1, 3) }, file);
    log.push(files.map(([b, a]) => `${b.length}->${a.length}`).join(" "));
    const tool = (list: [string[], string[]][]): Tool => ({ id: "p", kind: "edit", content: list.map(([b, a], i) => ({ type: "diff", path: `f${i}`, oldText: b.join("\n"), newText: a.join("\n") })) });
    const view = toolView(tool(files));
    if (view.type !== "diff") throw new Error(`not a diff view: ${view.type}`);
    let [added, removed] = [0, 0];
    for (const d of view.diffs) {
      if ("before" in d) {
        const kept = lcs(d.before, d.after);
        [added, removed] = [added + d.after.length - kept, removed + d.before.length - kept];
      } else {
        const marks = d.text.text.split("\n")[0].match(/^@@ -\d+,(\d+) \+\d+,(\d+) @@$/)!;
        [added, removed] = [added + Number(marks[2]), removed + Number(marks[1])];
      }
    }
    expect(toolFacts({ tool: tool(files), start: 0, end: 0 })).toEqual({ type: "diff", added, removed });
    expect(toolFacts({ tool: tool([...files].reverse()), start: 0, end: 0 })).toEqual({ type: "diff", added, removed });
  });
}, 120_000);

test("I59 property: events added at the end leave every block they do not change the same object, so what is on screen is not built again", async () => {
  let kept = 0;
  await forAll(300, (rng, log) => {
    const all = thread(rng, rng.int(2, 60));
    const cache = new BlockCache();
    let n = rng.int(1, all.length - 1);
    let was = cache.update(all.slice(0, n));
    while (n < all.length) {
      n = rng.int(n + 1, Math.min(all.length, n + 4));
      log.push(`to ${n}`);
      const now = cache.update(all.slice(0, n));
      const old = new Map(was.map((b) => [b.key, b]));
      for (const b of now) {
        const before = old.get(b.key);
        if (!before || JSON.stringify(before) !== JSON.stringify(b)) continue;
        kept++;
        expect([b.key, before === b]).toEqual([b.key, true]);
      }
      expect(cache.update(all.slice(0, n)) === now).toBe(true);
      was = now;
    }
  });
  expect(kept > 1000).toBe(true);
});

test("I59 property: a tool call's title is one line: its own when it is one, else the first line with text of its description, of the title, or the fallback", async () => {
  await forAll(1500, (rng, log) => {
    const part = () => rng.pick(["", " ", "Run it", "  ls -la  ", "`x`", "\t"]);
    const lines = () => Array.from({ length: rng.int(1, 4) }, part).join(rng.pick(["\n", "\r\n", "\r"]));
    const title = rng.pick([null, undefined, lines(), lines(), part()]);
    const description = rng.pick([undefined, 7, lines(), lines()]);
    const input = rng.pick([null, "text", [1], { description }, { description }, { description }]);
    log.push(JSON.stringify([title, input]));
    const shown = toolTitle({ id: "t", title, input } as unknown as Tool, "Tool");
    const first = (text: unknown) => (typeof text === "string" ? text.split(/\r\n|\r|\n/).map((l) => l.trim()).find((l) => l) : undefined);
    const own = typeof title === "string" && !/[\r\n]/.test(title) ? title.trim() : "";
    const said = input && typeof input === "object" && !Array.isArray(input) ? first((input as { description?: unknown }).description) : undefined;
    expect(shown).toBe(own || said || first(title) || "Tool");
    expect(/[\r\n]/.test(shown)).toBe(false);
  });
});

test("I59 property: an opened tool call shows its terminal, else a string output, else its text blocks but for the description, else the output as JSON; other blocks never mix into it", async () => {
  const seen = new Map<string, number>();
  await forAll(2000, (rng, log) => {
    const kind = rng.pick(["execute", "read", "search"] as const);
    const description = rng.pick([null, "Lists the folder"]);
    const texts = Array.from({ length: rng.int(0, 3) }, () => rng.pick(["Lists the folder", "one", "two\nlines"]));
    const other = Array.from({ length: rng.int(0, 2) }, () => rng.pick([{ type: "content", content: { type: "image", data: "IMAGE" } }, { type: "terminal", terminalId: "TERMINAL" }, { type: "content", content: { type: "resource_link", uri: "LINK" } }]));
    const content: unknown[] = [...texts.map((text) => ({ type: "content", content: { type: "text", text } })), ...other];
    if (rng.bool()) content.reverse();
    const output = rng.pick([null, null, "raw text", { duration: 3 }, { exit_code: 0 }, [1, 2], 5]);
    const terminal = kind === "execute" ? rng.pick([null, null, "$ ls"]) : null;
    const tool = { id: "t", kind, status: "completed", input: { command: "ls", ...(description ? { description } : {}) }, content, output, terminal } as unknown as Tool;
    log.push(JSON.stringify([kind, content, output, terminal]));
    const kept = content.flatMap((b) => {
      const c = (b as { content?: { type?: string; text?: string } }).content;
      return c?.type === "text" && c.text !== description ? [c.text!] : [];
    });
    const only = JSON.stringify(output) === '{"exit_code":0}';
    const [from, want] = terminal ? ["terminal", terminal] : typeof output === "string" ? ["string", output] : kept.length ? ["blocks", kept.join("\n")] : output !== null && !only ? ["json", JSON.stringify(output, null, 2)] : ["none", null];
    seen.set(from, (seen.get(from) ?? 0) + 1);
    const view = toolView(tool);
    if (kind !== "execute" && want === null) {
      expect(view.type).toBe("raw");
      return;
    }
    const text = view.type === "command" ? (view.output?.text ?? null) : view.type === "result" ? view.text.text : `a ${view.type} view`;
    expect(text).toBe(want);
    if (view.type === "command") expect(view.exit).toBe(only ? 0 : null);
  });
  expect([...seen.values()].every((n) => n > 50) && seen.size === 5).toBe(true);
});
