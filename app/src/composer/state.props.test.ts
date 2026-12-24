import { effect, signal } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import { fileChip, type Chip } from "./Attachments";
import { createComposerState, DRAFT_SAVE_MS, type ComposerState } from "./state";
import { mention, trigger } from "./Suggest";

const KEYS = ["m1:s1", "m1:s2", "m2:s1", "new:0"];
const FLAGS = ["Sending", "Stopping", "PendingConfig", "PendingQueue"] as const;
const BOOLS = ["PendingGoal", "PendingSwarm"] as const;

test("I63 property: drafts, in-flight locks, queue errors, attachments and photo picks stay with their machine and session; a stale token never clears a newer lock; pruning drops only the pruned sessions' drafts and picks", async () => {
  const seen = tally("a stale token against a newer lock", "a draft pruned", "a draft kept as others go", "a photo pick pruned", "a clear for a draft that changed since", "a clear for a draft as it was", "a file reference no longer named");
  await forAll(400, (rng, log) => {
    const state = createComposerState();
    const call = state as unknown as Record<string, (...args: unknown[]) => unknown>;
    const drafts = new Map<string, string>();
    const versions = new Map<string, number>();
    const gens: { key: string; gen: number; version: number }[] = [];
    let version = 0;
    const files = (list: readonly Chip[] | undefined) => (list ?? []).filter((c) => c.attach.kind === "file").length;
    const write = (k: string, v: string) => {
      if (v !== "@a.txt" && chips.has(k)) {
        const left = chips.get(k)!.filter((c) => c.attach.kind !== "file");
        if (files(chips.get(k))) versions.set(k, ++version);
        if (left.length) chips.set(k, left);
        else chips.delete(k);
      }
      if ((drafts.get(k) ?? "") !== v) versions.set(k, ++version);
      if (v) drafts.set(k, v);
      else drafts.delete(k);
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
      const was = new Map(KEYS.map((key) => [key, { draft: state.draft(key), files: files(state.chips(key)) }]));
      /** Situations this step may have reached, read off the state once it is held to the model. */
      const met: [Parameters<typeof seen.saw>[0], () => unknown][] = [];
      const k = rng.pick(KEYS);
      const op = rng.int(0, 8);
      if (op === 0) {
        const v = rng.pick(["", "t0", "t1", "t2", "@a.txt"]);
        state.setDraft(k, v);
        write(k, v);
        met.push(["a file reference no longer named", () => files(state.chips(k)) < was.get(k)!.files]);
        log.push(`draft ${k}=${v}`);
      } else if (op === 1) {
        if (rng.bool() || !gens.length) {
          gens.push({ key: k, gen: state.draftGen(k), version: versions.get(k) ?? 0 });
          log.push(`gen ${k}`);
          continue;
        }
        const g = rng.pick(gens);
        const moved = state.draftGen(g.key) !== g.gen;
        const before = was.get(g.key)!.draft;
        met.push(["a clear for a draft as it was", () => before && state.draft(g.key) === ""]);
        met.push(["a clear for a draft that changed since", () => before && moved && state.draft(g.key) === before]);
        state.clearDraftIf(g.key, g.gen);
        if ((versions.get(g.key) ?? 0) === g.version) write(g.key, "");
        log.push(`clearIf ${g.key} at ${g.version}`);
      } else if (op === 2) {
        const prefix = rng.pick(["m1:", "m2:", "new:"]);
        const keep = rng.bool() ? new Set(KEYS.filter(() => rng.bool())) : undefined;
        const held = KEYS.filter((key) => was.get(key)!.draft);
        const live = picks.filter((p) => p.handle.live());
        state.prunePrefix(prefix, keep);
        const dropped = (key: string) => key.startsWith(prefix) && !keep?.has(key);
        const gone = () => held.some((key) => !state.draft(key));
        met.push(["a draft pruned", gone]);
        met.push(["a draft kept as others go", () => gone() && held.some((key) => key.startsWith(prefix) && state.draft(key))]);
        met.push(["a photo pick pruned", () => live.some((p) => !p.handle.live())]);
        for (const key of [...drafts.keys()]) if (dropped(key)) drafts.delete(key);
        for (const key of [...chips.keys()]) if (dropped(key)) chips.delete(key);
        for (const key of [...versions.keys()]) if (dropped(key)) versions.delete(key);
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
        met.push(["a stale token against a newer lock", () => {
          const lock = (call[f.charAt(0).toLowerCase() + f.slice(1)]() as ReadonlyMap<string, number | { token: number }>).get(k);
          return lock !== undefined && (typeof lock === "number" ? lock : lock.token) > b.tok;
        }]);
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
        if (files(chips.get(k)) !== files(next)) versions.set(k, ++version);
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
      for (const [name, reached] of met) seen.saw(name, reached());
    }
  });
  seen.all();
});

const FILES = ["a", "ab", "a.b", "b"];

test("I79 reference property: through typing, picks, deletions, pastes, replaced drafts and sends in flight, the references are exactly the files picked and written in the text ever since", async () => {
  const seen = tally("a file picked", "a reference typed away", "a reference deleted", "a reference replaced", "words pasted at once", "a send lands on the draft it took", "a send lands after a change");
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
      const before = paths();
      let met: [Parameters<typeof seen.saw>[0], () => unknown][] = [];
      const fewer = () => paths().length < before.length;
      const op = rng.int(0, 5);
      if (op === 0) {
        const p = rng.pick(FILES);
        const base = `${text}${text && !/\s$/.test(text) ? " " : ""}@`;
        if (!paths().includes(p)) state.setChips(k, [...state.chips(k), fileChip(p)]);
        picked.add(p);
        met = [["a file picked", () => !before.includes(p) && paths().includes(p)]];
        write(mention(base, trigger(base, base.length, paths())!, p).text);
        log.push(`pick ${p}`);
      } else if (op === 1) {
        const typed = Array.from({ length: rng.int(1, 6) }, () => rng.pick(["a", "b", ".", " ", "@", "@a", "@ab "])).join("");
        write(text + typed);
        met = [["a reference typed away", fewer], ["words pasted at once", () => /\S\s+\S/.test(state.draft(k).slice(text.length))]];
        log.push(`type ${JSON.stringify(typed)}`);
      } else if (op === 2) {
        const a = rng.int(0, text.length);
        const b = rng.int(a, text.length);
        write(text.slice(0, a) + text.slice(b));
        met = [["a reference deleted", fewer]];
        log.push(`delete ${a}-${b}`);
      } else if (op === 3) {
        const next = Array.from({ length: rng.int(0, 4) }, () => rng.pick(["x", "@a", "@b", "@a.b", "@ab"])).join(" ");
        write(next);
        met = [["a reference replaced", fewer]];
        log.push(`replace ${JSON.stringify(next)}`);
      } else if (op === 4 || !sends.length) {
        sends.push({ gen: state.draftGen(k), version, ids: state.chips(k).map((c) => c.id) });
        log.push("send");
      } else {
        const s = sends.splice(rng.int(0, sends.length - 1), 1)[0];
        met = [state.draftGen(k) === s.gen ? ["a send lands on the draft it took", () => text && state.draft(k) === ""] : ["a send lands after a change", () => text && state.draft(k) === text]];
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
      for (const [name, reached] of met) seen.saw(name, reached());
    }
  });
  seen.all();
});

/** Timers that run only when the test moves the time. */
function fakeTime() {
  let now = 0;
  let id = 0;
  const due = new Map<number, { at: number; run: () => void }>();
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  globalThis.setTimeout = ((run: () => void, ms = 0) => (due.set(++id, { at: now + ms, run }), id)) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((t: number) => void due.delete(t)) as unknown as typeof clearTimeout;
  const advance = (ms: number) => {
    now += ms;
    for (const [t, d] of [...due].sort((a, b) => a[1].at - b[1].at)) {
      if (d.at > now || !due.has(t)) continue;
      due.delete(t);
      d.run();
    }
  };
  return { advance, waiting: () => due.size, drop: () => due.clear(), restore: () => ((globalThis.setTimeout = real.set), (globalThis.clearTimeout = real.clear)) };
}

const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

test("I82 draft property: memory, the stored drafts and what reaches storage follow the model through typing, sends that create a session, move away or fail, the new-session draft set aside and the machine changed, quits, crashes, unreadable keys and full session lists", async () => {
  const seen = tally("typed before the read is in", "a key that cannot be read", "a send that creates a session", "a send of a listed session", "a send whose draft moved away", "a send that fails", "a stored draft written again while it is sent", "set aside while sending", "set aside", "the machine changed", "a quit with a change unsaved", "a crash with a change unsaved", "a list without a stored session");
  const time = fakeTime();
  try {
    await forAll(400, async (rng, log) => {
      const disk = new Map<string, string>([["other", "x"]]);
      for (const k of ["m:a", "m:b", "m:new", "n:new"]) if (rng.bool()) disk.set(`draft:${k}`, `old ${k}`);
      let broken: string | null = null;
      /** The key whose read last failed. */
      let refused: string | null = null;
      const reads = new Map<string, number>();
      const store = {
        getItem: async (k: string) => {
          reads.set(k, (reads.get(k) ?? 0) + 1);
          if (k === broken) {
            refused = k;
            throw new Error("unreadable");
          }
          return disk.get(k) ?? null;
        },
        setItem: async (k: string, v: string) => void disk.set(k, v),
        removeItem: async (k: string) => void disk.delete(k),
        keys: async () => [...disk.keys()],
      };
      let machine: string | null = rng.pick(["m", "n", null]);
      let rev = 0;
      let clock = 0;
      let moves = 0;
      const view = signal(0);
      const moved = () => view.set(++moves);
      const memory = new Map<string, string>();
      const want = new Map<string, string>();
      const stored = new Map<string, string>();
      const changed = new Map<string, number>();
      const writes = new Map<string, number>();
      const known = new Set<string>();
      const origin = new Map<string, string>();
      const fresh = () => `new:${rev}`;
      const keys = () => ["m:a", "m:b", fresh()];
      const home = (key: string) => (key.startsWith("new:") ? (machine ? `draft:${machine}:new` : null) : `draft:${key}`);
      const due = (all = false) => {
        for (const [sk, at] of changed) {
          if (!all && clock - at < DRAFT_SAVE_MS) continue;
          changed.delete(sk);
          if (want.has(sk)) stored.set(sk, want.get(sk)!);
          else stored.delete(sk);
        }
      };
      const type = (key: string, text: string) => {
        const was = memory.get(key) ?? "";
        state.setDraft(key, text);
        if (text) memory.set(key, text);
        else memory.delete(key);
        const sk = home(key);
        if (sk && was !== text) {
          const o = origin.get(key);
          if (o && o !== sk && want.has(o) && want.get(o) === was) {
            writes.set(o, (writes.get(o) ?? 0) + 1);
            want.delete(o);
            changed.set(o, clock);
          }
          origin.set(key, sk);
          writes.set(sk, (writes.get(sk) ?? 0) + 1);
          if (text) want.set(sk, text);
          else want.delete(sk);
          changed.set(sk, clock);
        }
      };
      const restored = () => {
        for (const key of keys()) {
          const sk = home(key);
          if (sk && !memory.has(key) && want.has(sk)) (memory.set(key, want.get(sk)!), origin.set(key, sk));
        }
      };
      /** The machine the state last read, and the situations this step may have reached, read off the state and the disk once they are held to the model. */
      let asked: string | null = null;
      let met: [Parameters<typeof seen.saw>[0], () => unknown][] = [];
      let current: unknown = null;
      const open = () => {
        const st = createComposerState({ store, machine: () => (view(), (asked = machine)) });
        current = st;
        effect(() => {
          view();
          if (st === current) for (const k of keys()) st.restore(k);
        });
        return st;
      };
      let state!: ComposerState;
      const start = async () => {
        broken = rng.int(0, 3) === 0 ? rng.pick([...disk.keys()]) : null;
        const listed = [...disk.keys()].filter((k) => k.startsWith("draft:"));
        for (const k of listed) known.add(k);
        reads.clear();
        refused = null;
        state = open();
        moved();
        memory.clear();
        origin.clear();
        for (const [k, v] of disk) if (k.startsWith("draft:") && k !== broken) want.set(k, v);
        let early: string | null = null;
        let unread = false;
        if (broken) want.delete(broken);
        if (rng.bool()) {
          const key = (early = rng.pick(keys()));
          log.push(`early ${key}`);
          unread = reads.size === 0;
          type(key, "early");
        }
        await settle();
        expect([...reads].sort()).toEqual(listed.map((k) => [k, 1]).sort());
        seen.saw("a key that cannot be read", refused !== null && !keys().some((k) => home(k) === refused && state.draft(k)));
        if (early) {
          const at = home(early);
          expect(state.draft(early)).toBe("early");
          seen.saw("typed before the read is in", unread && at && at !== broken && reads.has(at));
        }
        restored();
      };
      log.push(`start ${machine}`);
      await start();
      for (const [k, v] of disk) if (k.startsWith("draft:")) stored.set(k, v);
      for (let step = 0; step < 18; step++) {
        const op = rng.int(0, 8);
        if (op <= 1) {
          const key = rng.pick(keys());
          const text = rng.pick(["", "a", "b c", "日本"]);
          log.push(`type ${key} ${JSON.stringify(text)}`);
          type(key, text);
        } else if (op === 2) {
          const key = rng.pick(keys());
          const outcome = rng.pick(key.startsWith("new:") ? ["ok", "moved", "fails"] : ["ok", "fails"]);
          const ok = outcome === "ok";
          log.push(`send ${key} ${outcome}`);
          const o = origin.get(key);
          const held = o && want.get(o) === memory.get(key) ? o : null;
          const text = memory.get(key) ?? "";
          const before = state.draft(key);
          const kept = held !== null && disk.has(held);
          const n = held ? (writes.get(held) ?? 0) : 0;
          const gen = state.draftGen(key);
          const tok = state.beginSending(key);
          const aside = () => {
            state.forget(key);
            memory.delete(key);
            origin.delete(key);
            moved();
          };
          const created = ok && key.startsWith("new:");
          const late = rng.bool();
          if (key.startsWith("new:") && rng.bool()) {
            log.push("set aside while sending");
            rev++;
            aside();
            const apart = before && state.sending().has(key) && state.draft(key) === "";
            met.push(["set aside while sending", () => apart]);
            if (rng.bool()) {
              const later = rng.pick(["later", text || "later"]);
              log.push(`type ${fresh()} ${JSON.stringify(later)}`);
              type(fresh(), later);
            }
          }
          if (created) {
            rev++;
            machine = rng.pick(["m", "n", null]);
            log.push(`created; machine ${machine}${late ? ", cleared first" : ""}`);
            if (!late) aside();
          }
          if (outcome === "moved") {
            machine = rng.pick(["m", "n", null]);
            log.push(`moved to ${machine}`);
            moved();
          }
          if (outcome === "fails") met.push(["a send that fails", () => before && state.draft(key) === before && !state.sending().has(key)]);
          else {
            met.push(["a stored draft written again while it is sent", () => kept && disk.has(held!)]);
            met.push(["a send whose draft moved away", () => !ok && kept && !disk.has(held!) && home(key) !== held && state.draft(key) === before]);
            state.dropSent(key);
            if (held && (writes.get(held) ?? 0) === n) (want.delete(held), changed.delete(held), stored.delete(held));
          }
          if (ok) {
            const full = state.draft(key);
            state.clearDraftIf(key, gen);
            const cleared = full && state.draft(key) === "";
            met.push([key.startsWith("new:") ? "a send that creates a session" : "a send of a listed session", () => cleared]);
            memory.delete(key);
          }
          if (created && late) aside();
          state.endSending(key, tok);
        } else if (op === 3) {
          machine = rng.pick(["m", "n", null]);
          log.push(`machine ${machine}`);
          const from = asked;
          met.push(["the machine changed", () => asked !== from && state.draft(fresh())]);
          moved();
        } else if (op === 4) {
          log.push("set aside");
          const old = fresh();
          const before = state.draft(old);
          met.push(["set aside", () => before && state.draft(old) === ""]);
          rev++;
          state.forget(old);
          memory.delete(old);
          state.prunePrefix("new:");
          for (const k of [...origin.keys()]) if (k.startsWith("new:")) origin.delete(k);
          moved();
        } else if (op === 5) {
          const ms = rng.pick([100, 399, 400, 1000]);
          log.push(`wait ${ms}`);
          clock += ms;
          time.advance(ms);
          await settle();
          due();
        } else if (op === 6) {
          const live = new Set(["m:a", "m:b"].filter(() => rng.bool()));
          log.push(`listed ${[...live]}`);
          const had = ["draft:m:a", "draft:m:b"].filter((k) => disk.has(k));
          met.push(["a list without a stored session", () => had.some((k) => !disk.has(k))]);
          state.prunePrefix("m:", live);
          await settle();
          for (const k of ["m:a", "m:b"]) {
            if (live.has(k)) continue;
            const sk = `draft:${k}`;
            if (want.has(sk) || changed.has(sk) || known.has(sk)) (want.delete(sk), changed.delete(sk), stored.delete(sk));
            memory.delete(k);
            origin.delete(k);
          }
        } else {
          const quit = op === 7;
          log.push(quit ? "quit" : "crash");
          const waiting = time.waiting();
          if (quit) {
            await state.flushAll();
            due(true);
            const written = waiting > 0 && time.waiting() === 0;
            met.push(["a quit with a change unsaved", () => written]);
          } else {
            changed.clear();
            met.push(["a crash with a change unsaved", () => waiting]);
          }
          time.drop();
          want.clear();
          for (const [k, v] of stored) want.set(k, v);
          await start();
          log.push(`broken ${broken}`);
        }
        await settle();
        restored();
        for (const k of keys()) expect([k, state.draft(k)]).toEqual([k, memory.get(k) ?? ""]);
        expect([...disk].filter(([k]) => k.startsWith("draft:")).sort()).toEqual([...stored].sort());
        expect(disk.get("other")).toBe("x");
        for (const [name, reached] of met) seen.saw(name, reached());
        met = [];
      }
    });
    seen.all();
  } finally {
    time.restore();
  }
}, 120_000);
