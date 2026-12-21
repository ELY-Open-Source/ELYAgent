import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { BlockCache, blocks, clip, CLIP_CHARS, CLIP_LINES, DIFF_CELLS, DIFF_LINES, rows, toolFacts, toolView, type Block, type Row } from "./model";

/** A thread of random events: user messages open numbered turns (or none, as in old threads), a running status may open a retry turn. */
function thread(rng: Rng, n: number): ThreadEvent[] {
  const out: ThreadEvent[] = [];
  const numbered = rng.int(0, 3) > 0;
  let turn = 0;
  for (let seq = 1; seq <= n; seq++) {
    const at = seq * 10;
    const kind = rng.int(0, 9);
    let e: Record<string, unknown>;
    if (kind === 0) e = { type: "user", text: `u${seq}`, ...(numbered ? { turn: ++turn } : {}) };
    else if (kind <= 2) e = { type: "text", text: rng.pick(["a", " ", "b\n"]) };
    else if (kind === 3) e = { type: "thought", text: "t" };
    else if (kind <= 5) e = { type: "tool", id: rng.pick(["x", "y", "z"]), kind: rng.pick(["edit", "read", "execute"]), status: rng.pick(["pending", "completed", "failed"]) };
    else if (kind === 6) e = { type: "consult", role: "r", ms: 5 };
    else if (kind === 7) e = { type: "plan", steps: [{ content: `p${seq}`, status: "pending" }] };
    else if (kind === 8) e = rng.bool() || !numbered ? { type: "status", status: "done" } : { type: "status", status: "running", turn: rng.bool() ? turn : ++turn };
    else e = { type: "error", message: "boom" };
    out.push({ seq, at, ...e } as ThreadEvent);
  }
  return out;
}

const keyOf = (r: Row | Block) => r.key;

test("I59 property: BlockCache over any appends, prepends and replaced events equals blocks of the whole list", async () => {
  await forAll(400, (rng, log) => {
    const all = thread(rng, rng.int(1, 60));
    const cache = new BlockCache();
    let lo = rng.int(0, all.length - 1);
    let hi = lo + 1;
    let view = all.slice(lo, hi);
    for (let step = 0; step < 25; step++) {
      const op = rng.int(0, 3);
      if (op === 0 && hi < all.length) {
        hi = rng.int(hi + 1, Math.min(all.length, hi + 5));
        view = [...view, ...all.slice(view.length + lo, hi)];
        log.push(`append to ${hi}`);
      } else if (op === 1 && lo > 0) {
        lo = rng.int(Math.max(0, lo - 5), lo - 1);
        view = [...all.slice(lo, lo + (hi - lo) - view.length), ...view];
        log.push(`prepend from ${lo}`);
      } else if (op === 2) {
        const i = rng.int(0, view.length - 1);
        view = view.map((e, k) => (k !== i ? e : e.type === "text" ? { ...e, text: `${e.text}!` } : e.type === "tool" ? { ...e, status: e.status === "failed" ? "completed" : "failed" } : { ...e, at: e.at + 1 }));
        log.push(`replace ${view[i].seq}`);
      } else {
        log.push("same");
      }
      expect(cache.update(view)).toEqual(blocks(view));
    }
  });
});

/** The changes row each tool call's turn shows, by the seq of the call's latest event (a page may cut a call's updates from its start). */
function changesOf(list: readonly Row[]): Map<number, string> {
  const out = new Map<number, string>();
  let tools: number[] = [];
  for (const r of list) {
    if (r.type === "work") tools = r.items.filter((b) => b.type === "tool").map((b) => (b.type === "tool" ? b.last : 0));
    else if (r.type === "changes") for (const k of tools) out.set(k, r.key);
    else if (r.type === "user" || r.type === "retry") tools = [];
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
    for (const [tool, key] of whole) {
      if (tool < events[0].seq) continue;
      const turn = Number(key.slice("changes:".length));
      const numbered = events.some((e) => e.seq < first.get(tool)! && (e.type === "user" || (e.type === "status" && e.status === "running")) && e.turn === turn);
      expect([tool, page.get(tool)]).toEqual([tool, numbered ? key : undefined]);
    }
    for (const tool of page.keys()) expect([tool, whole.has(tool)]).toEqual([tool, true]);
  });
});

test("I59 property: each turn's tool calls, thoughts and consults fold into its work, its text after its last tool call or thought stays outside, and every block shows once", async () => {
  await forAll(400, (rng) => {
    const list = blocks(thread(rng, rng.int(1, 60)));
    const out = rows(list);
    const shown: string[] = [];
    for (const r of out) {
      if (r.type === "work") shown.push(...r.items.map(keyOf));
      else if (r.type !== "changes") shown.push(r.key);
      if (r.type !== "work") expect(["tool", "thought", "consult"].includes(r.type)).toBe(false);
    }
    expect([...shown].sort()).toEqual(list.map(keyOf).sort());
    const inWork = new Set(out.flatMap((r) => (r.type === "work" ? r.items.map(keyOf) : [])));
    let start = 0;
    for (let i = 0; i <= list.length; i++) {
      if (i < list.length && list[i].type !== "user" && list[i].type !== "retry") continue;
      const turn = list.slice(start, i);
      let upTo = -1;
      for (const b of turn) if (b.type === "tool" || b.type === "thought") upTo = Math.max(upTo, b.last);
      for (const b of turn) if (b.type === "text") expect(inWork.has(b.key)).toBe(b.from < upTo);
      start = i + 1;
    }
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
