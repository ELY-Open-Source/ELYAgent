import { expect, test } from "nsh/test";
import { headAfter, NO_HEAD } from "../net/core";
import { forAll } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { BlockCache, blocks, isOpener, rows, trimAt, type Row } from "./model";

/** What a thread is made of, one symbol each; a turn's number is how many the thread has opened by then. */
const SYMBOLS = ["user", "retry", "text", "thought", "tool-open", "tool-done", "plan", "running", "joined"] as const;
const LENGTH = 5;

function thread(code: number): ThreadEvent[] {
  const out: ThreadEvent[] = [];
  let turn = 0;
  let called = false;
  for (let n = code; n > 0; n = Math.floor((n - 1) / SYMBOLS.length)) {
    const kind = SYMBOLS[(n - 1) % SYMBOLS.length];
    const seq = out.length + 1;
    const e = {
      user: () => ({ type: "user", text: "u", turn: ++turn }),
      retry: () => ({ type: "status", status: "running", turn: ++turn }),
      text: () => ({ type: "text", text: "a" }),
      thought: () => ({ type: "thought", text: "t" }),
      "tool-open": () => ({ type: "tool", id: "x", ...(called ? {} : { title: "Edit" }), kind: "edit", status: "pending" }),
      "tool-done": () => ({ type: "tool", id: "x", status: "completed" }),
      plan: () => ({ type: "plan", steps: [{ content: `p${seq}`, status: "pending" }] }),
      joined: () => ({ type: "user", text: "j", joined: true, ...(turn ? { turn } : {}) }),
      running: () => ({ type: "status", status: "running", ...(turn ? { turn } : {}) }),
    }[kind]();
    called = kind === "tool-open" || (called && kind !== "user" && kind !== "retry");
    out.push({ seq, at: seq, ...e } as ThreadEvent);
  }
  return out;
}

/** The changes row under each tool call, by the seq of the call's first event. */
function changesOf(list: readonly Row[]): [number, string][] {
  const out: [number, string][] = [];
  let tools: number[] = [];
  for (const r of list) {
    if (r.type === "tool") tools.push(r.first);
    else if (r.type === "changes") out.push(...tools.map((t): [number, string] => [t, r.key]));
    else if (isOpener(r)) tools = [];
  }
  return out;
}

const CASES = Array.from({ length: LENGTH }, (_, i) => SYMBOLS.length ** (i + 1)).reduce((a, b) => a + b, 0);

test("I59 exhaustive: in every thread of up to 5 events, however it is split in two the cache gives the blocks of the whole, a page that knows what came before it shows each call's changes as the whole does, and every row trimAt is asked about stays with all below it", async () => {
  let [cuts, code] = [0, 0];
  const seen = new Set<string>();
  await forAll(CASES, (_, log) => {
    const all = thread(++code);
    seen.add(JSON.stringify(all));
    log.push(JSON.stringify(all.map((e) => (e.type === "status" ? `${e.status}` : e.type === "tool" ? `tool ${e.status}` : e.type))));
    const list = blocks(all);
    const shown = rows(list);
    const changes = changesOf(shown);
    for (let cut = 1; cut < all.length; cut++) {
      const cache = new BlockCache();
      cache.update(all.slice(0, cut));
      expect(cache.update(all)).toEqual(list);
      const head = headAfter(NO_HEAD, all.slice(0, cut));
      const split = shown.find((r) => r.type === "tool" && r.first <= cut && r.last > cut) as { last: number } | undefined;
      // What a page holds of a call it cuts in two may show by itself.
      const own = changesOf(rows(blocks(all.slice(cut), head), [], head)).filter(([first]) => !split || first > split.last || changes.some(([f]) => f === first));
      expect(own).toEqual(changes.filter(([first]) => first > cut));
    }
    shown.forEach((_, k) => {
      const seq = trimAt(list, shown, k);
      if (seq === null) return;
      cuts++;
      const head = headAfter(NO_HEAD, all.slice(0, seq - 1));
      const left = rows(blocks(all.slice(seq - 1), head), [], head);
      expect([k, left.slice(left.length - (shown.length - k))]).toEqual([k, shown.slice(k)]);
    });
  });
  // 9 kinds of event in 1 to 5 places, each thread met once.
  expect([code, seen.size]).toEqual([66_429, 9 + 81 + 729 + 6_561 + 59_049]);
  expect(cuts > 1000).toBe(true);
}, 300_000);
