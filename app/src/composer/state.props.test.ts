import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { fileChip, type Chip } from "./Attachments";
import { createComposerState } from "./state";
import { mention, trigger } from "./Suggest";

const KEYS = ["m1:s1", "m1:s2", "m2:s1", "new:0"];
const FLAGS = ["Sending", "Stopping", "PendingConfig", "PendingQueue"] as const;
const BOOLS = ["PendingGoal", "PendingSwarm"] as const;

test("I63 property: drafts, in-flight locks, queue errors, attachments and photo picks stay with their machine and session; a stale token never clears a newer lock; pruning drops only the pruned sessions' drafts and picks", async () => {
  await forAll(400, (rng, log) => {
    const state = createComposerState();
    const call = state as unknown as Record<string, (...args: unknown[]) => unknown>;
    const drafts = new Map<string, string>();
    const versions = new Map<string, number>();
    const gens: { key: string; gen: number; version: number }[] = [];
    let version = 0;
    const write = (k: string, v: string) => {
      if ((drafts.get(k) ?? "") !== v) versions.set(k, ++version);
      if (v) drafts.set(k, v);
      else drafts.delete(k);
      if (v !== "@a.txt" && chips.has(k)) {
        const left = chips.get(k)!.filter((c) => c.attach.kind !== "file");
        if (left.length) chips.set(k, left);
        else chips.delete(k);
      }
    };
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
        const v = rng.pick(["", "t0", "t1", "t2", "@a.txt"]);
        state.setDraft(k, v);
        write(k, v);
        log.push(`draft ${k}=${v}`);
      } else if (op === 1) {
        if (rng.bool() || !gens.length) {
          gens.push({ key: k, gen: state.draftGen(k), version: versions.get(k) ?? 0 });
          log.push(`gen ${k}`);
          continue;
        }
        const g = rng.pick(gens);
        state.clearDraftIf(g.key, g.gen);
        if ((versions.get(g.key) ?? 0) === g.version) write(g.key, "");
        log.push(`clearIf ${g.key} at ${g.version}`);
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
        const next = Array.from({ length: rng.int(0, 2) }, (_, i): Chip => ({ id: `${k}#${step}.${i}`, attach: rng.bool() ? { kind: "file", path: "a.txt" } : ({ kind: "image" } as Chip["attach"]), name: "a.txt" }));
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

const FILES = ["a", "ab", "a.b", "b"];

test("I79 reference property: through typing, picks, deletions, pastes, replaced drafts and sends in flight, the references are exactly the files picked and written in the text ever since", async () => {
  await forAll(400, (rng, log) => {
    const state = createComposerState();
    const k = "m:s";
    let picked = new Set<string>();
    let version = 0;
    const sends: { gen: number; version: number; ids: string[] }[] = [];
    const named = (text: string) => new Set(text.split(/\s+/).flatMap((w) => (w.startsWith("@") && FILES.includes(w.slice(1)) ? [w.slice(1)] : [])));
    const write = (text: string) => {
      if (text !== state.draft(k)) version++;
      state.setDraft(k, text);
      const n = named(text);
      picked = new Set([...picked].filter((p) => n.has(p)));
    };
    const paths = () => state.chips(k).flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : []));
    for (let step = 0; step < 30; step++) {
      const text = state.draft(k);
      const op = rng.int(0, 5);
      if (op === 0) {
        const p = rng.pick(FILES);
        const base = `${text}${text && !/\s$/.test(text) ? " " : ""}@`;
        if (!paths().includes(p)) state.setChips(k, [...state.chips(k), fileChip(p)]);
        picked.add(p);
        write(mention(base, trigger(base, base.length, paths())!, p).text);
        log.push(`pick ${p}`);
      } else if (op === 1) {
        const typed = Array.from({ length: rng.int(1, 6) }, () => rng.pick(["a", "b", ".", " ", "@", "@a", "@ab "])).join("");
        write(text + typed);
        log.push(`type ${JSON.stringify(typed)}`);
      } else if (op === 2) {
        const a = rng.int(0, text.length);
        const b = rng.int(a, text.length);
        write(text.slice(0, a) + text.slice(b));
        log.push(`delete ${a}-${b}`);
      } else if (op === 3) {
        const next = Array.from({ length: rng.int(0, 4) }, () => rng.pick(["x", "@a", "@b", "@a.b", "@ab"])).join(" ");
        write(next);
        log.push(`replace ${JSON.stringify(next)}`);
      } else if (op === 4 || !sends.length) {
        sends.push({ gen: state.draftGen(k), version, ids: state.chips(k).map((c) => c.id) });
        log.push("send");
      } else {
        const s = sends.splice(rng.int(0, sends.length - 1), 1)[0];
        state.clearDraftIf(k, s.gen);
        if (s.version === version) {
          version++;
          picked = new Set();
        }
        state.setChips(k, state.chips(k).filter((c) => !s.ids.includes(c.id) || c.attach.kind === "file"));
        log.push(`sent ${s.version}`);
      }
      expect(new Set(paths())).toEqual(picked);
      expect(paths().length).toBe(picked.size);
    }
  });
});
