import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Chip } from "./Attachments";
import { createComposerState } from "./state";

const KEYS = ["m1:s1", "m1:s2", "m2:s1", "new:0"];
const FLAGS = ["Sending", "Stopping", "PendingConfig", "PendingQueue"] as const;
const BOOLS = ["PendingGoal", "PendingSwarm"] as const;

test("I63 property: drafts, in-flight locks, queue errors, attachments and photo picks stay with their machine and session; a stale token never clears a newer lock; pruning drops only the pruned sessions' drafts and picks", async () => {
  await forAll(400, (rng, log) => {
    const state = createComposerState();
    const call = state as unknown as Record<string, (...args: unknown[]) => unknown>;
    const drafts = new Map<string, string>();
    type Begin = { id: number; tok: number };
    const flags = new Map<string, Map<string, Begin>>(FLAGS.map((f) => [f, new Map()]));
    const bools = new Map<string, Map<string, { value: boolean } & Begin>>(BOOLS.map((f) => [f, new Map()]));
    const begins = new Map<string, Begin[]>();
    let id = 0;
    const begin = (f: string, k: string, tok: number): Begin => {
      const b = { id: ++id, tok };
      begins.set(`${f}/${k}`, [...(begins.get(`${f}/${k}`) ?? []), b]);
      return b;
    };
    const errors = new Map<string, string>();
    const chips = new Map<string, Chip[]>();
    const picks: { key: string; live: boolean; handle: { live: () => boolean; end: () => void } }[] = [];
    for (let step = 0; step < 40; step++) {
      const k = rng.pick(KEYS);
      const op = rng.int(0, 8);
      if (op === 0) {
        const v = rng.bool() ? "" : `t${rng.int(0, 3)}`;
        state.setDraft(k, v);
        if (v) drafts.set(k, v);
        else drafts.delete(k);
        log.push(`draft ${k}=${v}`);
      } else if (op === 1) {
        const expected = rng.bool() ? (drafts.get(k) ?? "") : `t${rng.int(0, 3)}`;
        state.clearDraftIf(k, expected);
        if (drafts.get(k) === expected) drafts.delete(k);
        log.push(`clearIf ${k}=${expected}`);
      } else if (op === 2) {
        const prefix = rng.pick(["m1:", "m2:", "new:"]);
        const keep = rng.bool() ? new Set(KEYS.filter(() => rng.bool())) : undefined;
        state.prunePrefix(prefix, keep);
        const dropped = (key: string) => key.startsWith(prefix) && !keep?.has(key);
        for (const key of [...drafts.keys()]) if (dropped(key)) drafts.delete(key);
        for (const key of [...chips.keys()]) if (dropped(key)) chips.delete(key);
        for (const p of picks) if (dropped(p.key)) p.live = false;
        log.push(`prune ${prefix} keep ${keep ? [...keep].join(",") : "-"}`);
      } else if (op === 3) {
        const f = rng.pick(FLAGS);
        flags.get(f)!.set(k, begin(f, k, call[`begin${f}`](k) as number));
        log.push(`begin${f} ${k}`);
      } else if (op === 4) {
        const f = rng.pick([...FLAGS, ...BOOLS]);
        const held = begins.get(`${f}/${k}`);
        if (!held?.length) continue;
        const b = rng.pick(held);
        call[`end${f}`](k, b.tok);
        const model = (FLAGS as readonly string[]).includes(f) ? flags.get(f)! : bools.get(f)!;
        if (model.get(k)?.id === b.id) model.delete(k);
        log.push(`end${f} ${k} begin ${b.id}`);
      } else if (op === 5) {
        const f = rng.pick(BOOLS);
        const value = rng.bool();
        bools.get(f)!.set(k, { value, ...begin(f, k, call[`begin${f}`](k, value) as number) });
        log.push(`begin${f} ${k} ${value}`);
      } else if (op === 6) {
        const message = rng.bool() ? null : `e${rng.int(0, 3)}`;
        state.setQueueError(k, message);
        if (message) errors.set(k, message);
        else errors.delete(k);
        log.push(`queueError ${k}=${message}`);
      } else if (op === 7) {
        const next = Array.from({ length: rng.int(0, 2) }, (_, i) => ({ id: `${k}#${step}.${i}`, kind: "file", path: "a.txt", name: "a.txt" }) as unknown as Chip);
        state.setChips(k, next);
        if (next.length) chips.set(k, next);
        else chips.delete(k);
        log.push(`chips ${k} ${next.length}`);
      } else if (rng.bool() || !picks.length) {
        picks.push({ key: k, live: true, handle: state.beginPick(k) });
        log.push(`pick ${k}`);
      } else {
        const p = picks.splice(rng.int(0, picks.length - 1), 1)[0];
        p.handle.end();
        log.push(`end pick ${p.key}`);
      }
      for (const key of KEYS) {
        expect(state.draft(key)).toBe(drafts.get(key) ?? "");
        for (const f of FLAGS) expect((call[f.charAt(0).toLowerCase() + f.slice(1)]() as ReadonlyMap<string, number>).get(key)).toBe(flags.get(f)!.get(key)?.tok);
        for (const f of BOOLS) {
          const b = bools.get(f)!.get(key);
          expect((call[f.charAt(0).toLowerCase() + f.slice(1)]() as ReadonlyMap<string, unknown>).get(key)).toEqual(b && { value: b.value, token: b.tok });
        }
        expect(state.queueError(key)).toBe(errors.get(key) ?? null);
        expect(state.chips(key)).toEqual(chips.get(key) ?? []);
      }
      for (const p of picks) expect(p.handle.live()).toBe(p.live);
    }
  });
});
