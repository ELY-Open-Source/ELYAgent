import { platform, signal, type KeyEvent } from "nsh";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import { tally } from "../tally";
import type { MachineSessions, SidebarRow, ThreadSelection } from "../tree/model";
import { jumps, modHeld } from "./jump";
import { createRecent } from "./recent";

const session = (id: string, more: object = {}) => ({ id, title: `Title ${id}`, dir: "/w", active: 1, ...more }) as unknown as Session;

test("T225 property: Ctrl+Tab goes back through the sessions by last use, further with each press, and Ctrl+Shift+Tab the other way; the order stands until the key is let go or a second passes, then the one it stopped at is the last used; deleted sessions are passed over", async () => {
  const seen = tally("two back", "round the end", "a deleted one passed over", "from a new session", "settled by time");
  const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
  let due: (() => void) | null = null;
  globalThis.setTimeout = ((run: () => void) => ((due = run), 1)) as unknown as typeof setTimeout;
  globalThis.clearTimeout = (() => (due = null)) as unknown as typeof clearTimeout;
  try {
    await forAll(400, (rng, log) => {
      let ids = ["a", "b", "c", "d", "e"].slice(0, rng.int(1, 5));
      // The others come by activity, the latest first.
      const sessions = new Map(ids.map((id, i) => [id, session(id, { active: 100 - i })]));
      const machines = signal<MachineSessions[]>([]);
      const push = () => machines.set([{ machine: { id: "m", name: "m", online: true }, sessions: ids.map((id) => sessions.get(id)!) }]);
      push();
      const selected = signal<ThreadSelection | null>(null);
      const recent = createRecent({ machines, selected, isRun: () => false, open: (to) => selected.set(to) });
      let order = [...ids];
      let walk: { keys: string[]; at: number } | null = null;
      const open = () => selected()?.session ?? null;
      const settle = () => {
        walk = null;
        if (open()) order = [open()!, ...order.filter((id) => id !== open())];
      };
      for (let step = 0; step < 14; step++) {
        const op = rng.pick(["next", "next", "next", "previous", "release", "time", "pick", "new", "delete"]);
        log.push(op);
        if (op === "next" || op === "previous") {
          const by = op === "next" ? 1 : -1;
          walk ??= { keys: order.filter((id) => ids.includes(id)), at: order.filter((id) => ids.includes(id)).indexOf(open() ?? "") };
          const from = walk.at;
          const [was, n] = [open(), walk.keys.length];
          let passed = false;
          let to: string | null = null;
          for (let i = 0, at = walk.at; i < n && to === null; i++) {
            at = at < 0 ? (by > 0 ? 0 : n - 1) : (at + by + n) % n;
            if (!ids.includes(walk.keys[at])) passed = true;
            else if (walk.keys[at] !== was) [to, walk.at] = [walk.keys[at], at];
          }
          recent.step(by);
          expect([log.join(), open()]).toEqual([log.join(), to ?? was]);
          if (to === null) walk = null;
          seen.saw("two back", from === 1 && by === 1 && walk?.at === 2);
          seen.saw("round the end", to && from > 0 && by === 1 && walk?.at === 0);
          seen.saw("a deleted one passed over", to && passed);
          seen.saw("from a new session", was === null && to);
        } else if (op === "release") {
          recent.settle();
          settle();
        } else if (op === "time") {
          seen.saw("settled by time", due && walk);
          (due as (() => void) | null)?.();
          settle();
        } else if (op === "pick" && ids.length) {
          const id = rng.pick(ids);
          const same = walk && walk.keys[walk.at] === id;
          selected.set({ machine: "m", session: id, thread: "main" });
          if (!same) settle();
        } else if (op === "new") {
          selected.set(null);
          walk = null;
        } else if (op === "delete" && ids.length > 1) {
          const id = rng.pick(ids.filter((x) => x !== open()));
          if (!id) continue;
          ids = ids.filter((x) => x !== id);
          push();
        }
        if (walk === null) expect([log.join(), recent.others().map((s) => s.session.id)]).toEqual([log.join(), order.filter((id) => ids.includes(id) && id !== open())]);
      }
    });
  } finally {
    [globalThis.setTimeout, globalThis.clearTimeout] = [set, clear];
  }
  seen.all();
}, 60_000);

test("T225: sessions are found by title in any case, the latest active first and archived ones last; without use, archived ones and an automation's runs are not among the recent", () => {
  const list = [session("old", { active: 1 }), session("kept", { active: 9, archived: true }), session("new", { active: 5 }), session("run", { active: 7 }), session("else", { active: 8, title: "Other" })];
  const selected = signal<ThreadSelection | null>(null);
  const recent = createRecent({ machines: () => [{ machine: { id: "m", name: "m", online: true }, sessions: list }], selected, isRun: (_, s) => s.id === "run", open: () => {} });
  const ids = (all: readonly { session: Session }[]) => all.map((s) => s.session.id);
  expect(ids(recent.find("TITLE"))).toEqual(["run", "new", "old", "kept"]);
  expect(ids(recent.others())).toEqual(["else", "new", "old"]);
  selected.set({ machine: "m", session: "kept", thread: "main" });
  selected.set({ machine: "m", session: "old", thread: "main" });
  expect(ids(recent.others())).toEqual(["kept", "else", "new"]);
});

test("T225: the numbers go to the first nine sessions as the sidebar's rows stand, past titles, folders and Workers", () => {
  const machine = { id: "m", name: "m", online: true };
  const rows = [{ kind: "section" }, { kind: "session", machine, session: { id: "s0" } }, { kind: "worker", machine, session: { id: "s0" } }, { kind: "folder", machine }, ...Array.from({ length: 12 }, (_, i) => ({ kind: "session", machine, session: { id: `s${i + 1}` } }))] as unknown as SidebarRow[];
  expect(jumps(rows).map((s) => [s.machine, s.session, s.thread])).toEqual(Array.from({ length: 9 }, (_, i) => ["m", `s${i}`, "main"]));
  expect(jumps(rows.slice(0, 2)).length).toBe(1);
});

test("T225: an offline machine's sessions are neither recent, found, stepped to nor numbered", () => {
  const near = { id: "near", name: "near", online: true };
  const away = { id: "away", name: "away", online: false };
  const machines = signal<MachineSessions[]>([{ machine: away, sessions: [session("a1", { active: 9 }), session("a2", { active: 8 })] }, { machine: near, sessions: [session("n1", { active: 2 }), session("n2")] }]);
  const selected = signal<ThreadSelection | null>({ machine: "away", session: "a1", thread: "main" });
  const recent = createRecent({ machines, selected, isRun: () => false, open: (to) => selected.set(to) });
  const ids = (all: readonly { session: Session }[]) => all.map((s) => s.session.id);
  expect([ids(recent.others()), ids(recent.find("title"))]).toEqual([["n1", "n2"], ["n1", "n2"]]);
  recent.step(1);
  expect(selected()?.session).toBe("n1");
  recent.step(1);
  expect(selected()?.session).toBe("n2");
  recent.step(1);
  expect(selected()?.session).toBe("n1");
  recent.settle();
  const row = (machine: object, id: string) => ({ kind: "session", machine, session: { id } }) as unknown as SidebarRow;
  expect(jumps([row(away, "a1"), row(near, "n1"), row(away, "a2"), row(near, "n2")]).map((s) => s.session)).toEqual(["n1", "n2"]);
});

test("T225: the digits show while Ctrl, or Cmd on a Mac, alone is down; a walk through the sessions lasts while Control is, on every system, Shift or not", () => {
  const system = platform as { os: string };
  const was = system.os;
  const event = (key: string, on: Partial<KeyEvent["modifiers"]>) => ({ key, modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false, ...on } }) as KeyEvent;
  try {
    // A modifier's own event tells it as after the press on some systems, as before it on others.
    for (const [os, before] of ["windows", "linux", "macos"].flatMap((o) => [[o, false], [o, true]] as const)) {
      system.os = os;
      const mac = os === "macos";
      const { held, control, onKeyDown, onKeyUp } = modHeld(() => true);
      const now = () => [os, held(), control()];
      for (const [key, on, shows, walks] of [["Control", { control: true }, !mac, true], ["Meta", { platform: true }, mac, false]] as const) {
        onKeyDown(event(key, before ? {} : on));
        expect(now()).toEqual([os, shows, walks]);
        for (const [other, with_] of [["Shift", { shift: true }], ["Alt", { alt: true }]] as const) {
          onKeyDown(event(other, before ? on : { ...on, ...with_ }));
          expect(now()).toEqual([os, false, walks]);
          onKeyUp(event("Tab", { ...on, ...with_ }));
          expect(now()).toEqual([os, false, walks]);
          onKeyUp(event(other, before ? { ...on, ...with_ } : on));
          expect(now()).toEqual([os, shows, walks]);
        }
        onKeyUp(event(key, before ? on : {}));
        expect(now()).toEqual([os, false, false]);
      }
    }
  } finally {
    system.os = was;
  }
});
