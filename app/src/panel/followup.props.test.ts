import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Answer } from "../protocol/Answer";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import { FollowupStore, fitTurns } from "./followup";

const tick = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};
const KEYS = ["m1:s1", "m1:s2", "m2:s1"];

type Call = { key: string; question: string; earlier: FollowupTurn[]; settle: (ok: boolean) => void; dead: boolean };
type Entry = { question: string; status: "pending" | "answered" | "failed"; answer: string | null };

test("I61 property: follow-ups run one at a time per session in order, each carrying the answered turns before it, and a pruned session's late replies and queued asks go nowhere", async () => {
  await forAll(300, async (rng, log) => {
    const store = new FollowupStore();
    const calls: Call[] = [];
    const model = new Map<string, { entries: Entry[]; queue: string[]; flight: Call | null }>();
    const bucket = (key: string) => {
      if (!model.has(key)) model.set(key, { entries: [], queue: [], flight: null });
      return model.get(key)!;
    };
    let n = 0;
    /** Moves each session's next queued ask into flight once the store calls it. */
    const advance = () => {
      for (const [key, b] of model) {
        if (b.flight || !b.queue.length) continue;
        const call = calls.find((c) => c.key === key && !c.dead && c.question === b.queue[0] && c.settle !== undefined && !(c as { taken?: boolean }).taken);
        expect(call !== undefined).toBe(true);
        (call as { taken?: boolean }).taken = true;
        expect(call!.earlier).toEqual(b.entries.filter((e) => e.status === "answered").map((e) => ({ question: e.question, answer: e.answer! })));
        b.flight = call!;
        b.queue.shift();
      }
    };
    for (let step = 0; step < 30; step++) {
      const key = rng.pick(KEYS);
      const op = rng.int(0, 4);
      if (op <= 1) {
        const question = `q${++n}`;
        void store.ask(key, question, (q, earlier) => new Promise<Answer>((resolve, reject) => calls.push({ key, question: q, earlier, dead: false, settle: (ok) => (ok ? resolve({ text: `a${q}` } as Answer) : reject(new Error("no"))) })));
        const b = bucket(key);
        b.entries.push({ question, status: "pending", answer: null });
        b.queue.push(question);
        log.push(`ask ${key} ${question}`);
      } else if (op === 2) {
        const b = model.get(key);
        if (!b?.flight) continue;
        const ok = rng.int(0, 3) > 0;
        const call = b.flight;
        b.flight = null;
        call.settle(ok);
        const e = b.entries.find((x) => x.question === call.question)!;
        e.status = ok ? "answered" : "failed";
        if (ok) e.answer = `a${call.question}`;
        log.push(`${ok ? "answer" : "fail"} ${key} ${call.question}`);
      } else if (op === 3) {
        const machine = key.split(":")[0];
        const live = ["s1", "s2"].filter(() => rng.bool());
        store.pruneMachine(machine, live);
        for (const k of KEYS) if (k.startsWith(`${machine}:`) && !live.includes(k.split(":")[1]) && model.has(k)) {
          const b = model.get(k)!;
          if (b.flight) b.flight.dead = true;
          for (const c of calls) if (c.key === k) c.dead = true;
          model.delete(k);
        }
        log.push(`prune ${machine} keep ${live.join(",")}`);
      } else {
        const dead = calls.filter((c) => c.dead && !(c as { gone?: boolean }).gone);
        if (!dead.length) continue;
        const c = rng.pick(dead);
        (c as { gone?: boolean }).gone = true;
        c.settle(rng.bool());
        log.push(`late reply ${c.key} ${c.question}`);
      }
      await tick();
      advance();
      for (const k of KEYS) {
        const b = model.get(k);
        expect(store.entries(k).map((e) => ({ question: e.question, status: e.status, answer: e.answer }))).toEqual(b?.entries ?? []);
      }
      const live = calls.filter((c) => !c.dead && !(c as { taken?: boolean }).taken);
      expect(live.length).toBe(0);
    }
  });
}, 120_000);

test("T133 T31 property, a follow-up carries the newest earlier turns that fit one frame, in order, and drops only older ones", async () => {
  const units = ["a", "\u0001", "\"", "é", "😀", "\n"];
  await forAll(300, (rng, log) => {
    const limit = rng.int(200, 4000);
    const piece = () => units[rng.int(0, units.length - 1)].repeat(rng.int(0, 300));
    const earlier: FollowupTurn[] = Array.from({ length: rng.int(0, 12) }, () => ({ question: piece(), answer: piece() }));
    const params = { session: "s1", question: piece(), ...(rng.bool() ? { model: piece(), level: piece() } : {}) };
    log.push(`limit ${limit}, ${earlier.length} turns, question ${params.question.length}, picked ${"model" in params}`);
    const kept = fitTurns(params, earlier, limit);
    const request = (turns: FollowupTurn[]) => Buffer.byteLength(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, method: "followup.ask", params: { ...params, earlier: turns } }));
    expect(kept).toEqual(earlier.slice(earlier.length - kept.length));
    if (kept.length) expect(request(kept) <= limit).toBe(true);
    if (kept.length < earlier.length) expect(request(earlier.slice(earlier.length - kept.length - 1)) > limit).toBe(true);
    const all = request(earlier);
    expect(fitTurns(params, earlier, all)).toEqual(earlier);
  });
});
