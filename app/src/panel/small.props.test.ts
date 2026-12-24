import { expect, test } from "nsh/test";
import type { Answer } from "../protocol/Answer";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import { FollowupStore } from "./followup";

const KEYS = ["m:a", "m:b"] as const;
type Key = (typeof KEYS)[number];
const DEPTH = 6;
type Call = { key: Key; question: string; earlier: FollowupTurn[]; done: (ok: boolean) => void };
type Turn = { question: string; status: "pending" | "answered" | "failed" };
/** A session's follow-ups since it was last pruned: its turns and the one out now. */
type Life = { turns: Turn[]; out: Call | null };

/** How many orders of up to `left` more steps there are, and how many end with two calls of one session out, by the rules alone: each session's unanswered asks since its pruning (null: none asked), and the calls its pruned lives still have out. Only the first unanswered ask is out; each call out is answered or fails. */
function orders(left: number, a: number | null, b: number | null, lateA: number, lateB: number): [number, number] {
  const sum: [number, number] = [1, lateA + (a ? 1 : 0) > 1 || lateB + (b ? 1 : 0) > 1 ? 1 : 0];
  const add = (times: number, ...to: [number | null, number | null, number, number]) => {
    const [all, two] = orders(left - 1, ...to);
    sum[0] += times * all;
    sum[1] += times * two;
  };
  if (left === 0) return sum;
  add(1, (a ?? 0) + 1, b, lateA, lateB);
  add(1, a, (b ?? 0) + 1, lateA, lateB);
  if (a !== null) add(1, null, b, lateA + (a ? 1 : 0), lateB);
  if (b !== null) add(1, a, null, lateA, lateB + (b ? 1 : 0));
  if (a) add(2, a - 1, b, lateA, lateB);
  if (b) add(2, a, b - 1, lateA, lateB);
  if (lateA) add(2 * lateA, a, b, lateA - 1, lateB);
  if (lateB) add(2 * lateB, a, b, lateA, lateB - 1);
  return sum;
}

test("I61 exhaustive: over every order of up to 6 asks, answers and failures of any call still out, and prunings, in two sessions, each session's life since its last pruning has one ask out at a time, the oldest, carrying its answered turns in order, and what a pruned life still has out or queued goes nowhere", async () => {
  let [cases, twoOut] = [0, 0];
  /** Replays `ops`; gives how many calls are out after them, null when the last one has nothing to act on. */
  const run = async (ops: readonly string[]): Promise<number | null> => {
    const store = new FollowupStore();
    const made: Call[] = [];
    let out: Call[] = [];
    const lives = new Map<Key, Life>();
    let [asked, sent] = [0, 0];
    for (const op of ops) {
      const [what, on] = op.split(" ");
      if (what === "ask") {
        const [key, question] = [on as Key, `q${asked++}`];
        void store.ask(key, question, (q, earlier) => new Promise<Answer>((ok, no) => made.push({ key, question: q, earlier, done: (good) => (good ? ok({ text: `a ${q}` } as Answer) : no(new Error("no"))) })));
        if (!lives.has(key)) lives.set(key, { turns: [], out: null });
        lives.get(key)!.turns.push({ question, status: "pending" });
      } else if (what === "prune") {
        if (!lives.delete(on as Key)) return null;
        store.pruneMachine("m", KEYS.filter((k) => k !== on).map((k) => k.slice(2)));
      } else {
        const call = out[Number(on)];
        out = out.filter((c) => c !== call);
        const life = lives.get(call.key);
        if (life?.out === call) {
          life.turns.find((t) => t.question === call.question)!.status = what === "ok" ? "answered" : "failed";
          life.out = null;
        }
        call.done(what === "ok");
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      const log = ops.join(", ");
      for (const [key, life] of lives) {
        const next = life.out ? undefined : life.turns.find((t) => t.status === "pending");
        if (!next) continue;
        const call = made.findLast((c) => c.key === key)!;
        expect([log, call?.question, call?.earlier]).toEqual([log, next.question, life.turns.filter((t) => t.status === "answered").map((t) => ({ question: t.question, answer: `a ${t.question}` }))]);
        life.out = call;
        out.push(call);
        sent++;
      }
      expect([log, made.length]).toEqual([log, sent]);
      for (const k of KEYS) expect([log, k, store.entries(k).map((e) => ({ question: e.question, status: e.status }))]).toEqual([log, k, lives.get(k)?.turns ?? []]);
    }
    cases++;
    if (KEYS.some((k) => out.filter((c) => c.key === k).length > 1)) twoOut++;
    return out.length;
  };
  const error = console.error;
  console.error = () => {};
  try {
    const walk = async (ops: readonly string[]): Promise<void> => {
      if (ops.length < 4) await new Promise((done) => setTimeout(done, 0));
      const waiting = await run(ops);
      if (waiting === null || ops.length === DEPTH) return;
      for (const op of ["ask m:a", "ask m:b", "prune m:a", "prune m:b"]) await walk([...ops, op]);
      for (let i = 0; i < waiting; i++) for (const how of ["ok", "no"]) await walk([...ops, `${how} ${i}`]);
    };
    await walk([]);
  } finally {
    console.error = error;
  }
  expect([[cases, twoOut], orders(DEPTH, null, null, 0, 0)]).toEqual([[10_165, 1_216], [10_165, 1_216]]);
}, 300_000);
