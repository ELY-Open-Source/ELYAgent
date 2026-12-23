import { signal, type ShowNotificationOptions } from "nsh";
import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import { createNotify, notifyId, notifyKind, pressTarget, type NotifyApi } from "./notify";

const base = { id: "s1", dir: "/w", agent: "stub", title: "Fix the build", status: "idle", goal: false, created: 1, updated: 1, ended: 1, active: false, rev: 1 } as unknown as Session;

test("notifyKind reports a new approval or a turn end that left attention, and nothing on first sight", () => {
  expect(notifyKind(undefined, { ...base, attention: "done", ended: 9 })).toBe(null);
  expect(notifyKind(base, { ...base, permits: ["p1"] })).toBe("approval");
  expect(notifyKind({ ...base, permits: ["p1"] }, { ...base, permits: ["p1"] })).toBe(null);
  expect(notifyKind(base, { ...base, ended: 2, attention: "failed" })).toBe("failed");
  expect(notifyKind(base, { ...base, ended: 2, attention: null })).toBe(null);
  expect(notifyKind(base, { ...base, attention: "done" })).toBe(null);
});

test("a notification id names its machine and session and reads back as the main thread", () => {
  const id = notifyId({ machine: "mac:1", session: "s\"1" });
  expect(pressTarget(id)).toEqual({ machine: "mac:1", session: "s\"1", thread: "main" });
  expect(pressTarget("other:1")).toBe(null);
});

type Answer = "granted" | "default" | "denied" | "unavailable";

function fake(initial: Answer) {
  const shown: ShowNotificationOptions[] = [];
  let press: ((p: { id: string }) => void) | null = null;
  const sys = { now: initial as Answer, asked: 0, hold: false, answer: null as null | (() => void) };
  const api: NotifyApi = {
    permission: async () => sys.now,
    requestPermission: () => {
      sys.asked += 1;
      const grant = () => {
        sys.now = "granted";
        return "granted" as const;
      };
      if (!sys.hold) return Promise.resolve(grant());
      return new Promise((r) => (sys.answer = () => r(grant())));
    },
    show: async (o) => {
      shown.push(o);
      return true;
    },
    on: (_e, l) => {
      press = l;
      return () => {
        press = null;
      };
    },
  };
  const saved = new Map<string, string>();
  const slow = { hold: false, release: null as null | (() => void) };
  const store = {
    getItem: async (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => {
      saved.set(k, v);
      if (!slow.hold) return Promise.resolve();
      return new Promise<void>((r) => (slow.release = r));
    },
  };
  return { api, store, shown, saved, sys, slow, press: (id: string) => press?.({ id }) };
}

const tick = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const local = (sessions: Session[]): MachineSessions[] => [{ machine: { id: "local", name: "A", online: true }, sessions }];
const sel = (session: string) => ({ machine: "local", session, thread: "main" as const });

function watched(f: ReturnType<typeof fake>, sessions: Session[] = [base]) {
  const n = createNotify(f.api, f.store);
  const machines = signal(local(sessions));
  const listed = signal(true);
  const viewing = signal(false);
  const selected = signal<ReturnType<typeof sel> | null>(null);
  const opened: unknown[] = [];
  n.watch({ machines, listed: () => listed(), viewing: () => viewing(), selected: () => selected(), open: (s) => opened.push(s) });
  return { n, machines, listed, viewing, selected, opened };
}

test("a turn end whose attention was cleared while the system asked is not shown", async () => {
  const f = fake("default");
  f.sys.hold = true;
  const w = watched(f);
  await tick();
  w.machines.set(local([{ ...base, ended: 2, attention: "input" }]));
  w.machines.set(local([{ ...base, ended: 2, attention: null }]));
  f.sys.answer!();
  await tick();
  expect(f.shown.length).toBe(0);
});

test("a turn end is shown once and the session being viewed is skipped", async () => {
  const f = fake("granted");
  const w = watched(f);
  await tick();
  expect(f.shown.length).toBe(0);
  w.machines.set(local([{ ...base, ended: 2, attention: "done" }]));
  await tick();
  expect(f.shown.length).toBe(1);
  expect(f.shown[0].title).toBe("Fix the build");
  expect(f.shown[0].id).toBe(notifyId({ machine: "local", session: "s1" }));
  w.viewing.set(true);
  w.machines.set(local([{ ...base, ended: 3, attention: "input" }]));
  await tick();
  expect(f.shown.length).toBe(1);
});

test("an approval that arrives while the system asks is shown once the user allows", async () => {
  const f = fake("default");
  f.sys.hold = true;
  const w = watched(f);
  await tick();
  w.machines.set(local([{ ...base, permits: ["p1"] }]));
  await tick();
  expect(f.shown.length).toBe(0);
  f.sys.answer!();
  await tick();
  expect(f.shown.length).toBe(1);
});

test("an approval that arrives while turning on is stored is shown after the system answers, and one answered meanwhile is not", async () => {
  const f = fake("denied");
  f.saved.set("settings.notify", "off");
  const w = watched(f, [base, { ...base, id: "s2" }]);
  await tick();
  f.sys.now = "granted";
  f.slow.hold = true;
  void w.n.set(true);
  w.machines.set(local([{ ...base, permits: ["p1"] }, { ...base, id: "s2", permits: ["q1"] }]));
  w.machines.set(local([{ ...base, permits: ["p1"] }, { ...base, id: "s2", permits: [] }]));
  await tick();
  expect(f.shown.length).toBe(1);
  f.slow.release!();
});

test("turning on then off before the system read returns asks nothing and shows nothing", async () => {
  const f = fake("default");
  f.saved.set("settings.notify", "off");
  const w = watched(f);
  await tick();
  f.sys.hold = true;
  void w.n.set(true);
  void w.n.set(false);
  w.machines.set(local([{ ...base, permits: ["p1"] }]));
  await tick();
  expect(f.sys.asked).toBe(0);
  expect(f.shown.length).toBe(0);
  expect(f.saved.get("settings.notify")).toBe("off");
});

test("a press waits for its machine's list on this connection, opens a listed session and drops a deleted one", async () => {
  const f = fake("granted");
  const w = watched(f, []);
  w.listed.set(false);
  w.machines.set(local([base]));
  f.press(notifyId({ machine: "local", session: "s1" }));
  expect(w.opened.length).toBe(0);
  w.listed.set(true);
  expect(w.opened).toEqual([sel("s1")]);
  w.listed.set(false);
  f.press(notifyId({ machine: "local", session: "gone" }));
  w.machines.set(local([{ ...base, title: "renamed" }]));
  w.listed.set(true);
  expect(w.opened.length).toBe(1);
});

test("a waiting press is dropped when the user picks another session first", async () => {
  const f = fake("granted");
  const w = watched(f);
  w.listed.set(false);
  f.press(notifyId({ machine: "local", session: "s1" }));
  w.selected.set(sel("other"));
  w.listed.set(true);
  expect(w.opened.length).toBe(0);
});

test("the switch starts on and asks the system, a stored off asks nothing, and turning it on reads the system again", async () => {
  const f = fake("default");
  const n = createNotify(f.api, f.store);
  await tick();
  expect(n.permission()).toBe("granted");
  f.saved.set("settings.notify", "off");
  f.sys.now = "denied";
  const off = createNotify(f.api, f.store);
  await tick();
  expect(off.permission()).toBe("denied");
  f.sys.now = "granted";
  await off.set(true);
  await tick();
  expect(off.permission()).toBe("granted");
  expect(f.sys.asked).toBe(1);
  expect(f.saved.get("settings.notify")).toBe("on");
  await n.set(false);
  expect(f.saved.get("settings.notify")).toBe("off");
  const again = createNotify(f.api, f.store);
  await tick();
  expect(again.wanted()).toBe(false);
});

test("a failed read leaves the switch usable, and a failed save turns it back", async () => {
  const f = fake("granted");
  let failing = true;
  const n = createNotify(f.api, {
    getItem: () => Promise.reject(new Error("disk")),
    setItem: (k, v) => (failing ? Promise.reject(new Error("disk")) : f.store.setItem(k, v)),
  });
  await tick();
  expect(n.error()).not.toBe(null);
  expect(n.settled()).toBe(true);
  await n.set(false);
  expect(n.wanted()).toBe(true);
  failing = false;
  await n.set(false);
  expect(n.error()).toBe(null);
  expect(n.wanted()).toBe(false);
});

test("a muted automation's runs send no notification; other runs and sessions still do, and the list is stored (T168)", async () => {
  const f = fake("granted");
  const run = { ...base, id: "r1", automation: "a1" } as Session;
  const other = { ...base, id: "r2", automation: "a2" } as Session;
  const w = watched(f, [run, other, base]);
  await tick();
  await w.n.mute("local", "a1", true);
  expect(w.n.muted("local", "a1")).toBe(true);
  expect(w.n.muted("other", "a1")).toBe(false);
  expect(JSON.parse(f.saved.get("settings.notify.muted")!)).toEqual([JSON.stringify(["local", "a1"])]);
  w.machines.set(local([{ ...run, ended: 2, attention: "done" }, { ...other, ended: 2, attention: "done" }, { ...base, ended: 2, attention: "done" }]));
  await tick();
  expect(f.shown.map((o) => o.id)).toEqual([notifyId({ machine: "local", session: "r2" }), notifyId({ machine: "local", session: "s1" })]);
  await w.n.mute("local", "a1", false);
  w.machines.set(local([{ ...run, ended: 3, permits: ["p"] }, { ...other, ended: 2, attention: "done" }, { ...base, ended: 2, attention: "done" }]));
  await tick();
  expect(f.shown.length).toBe(3);
});

test("the muted list is read back from storage, and a failed save rejects and puts back what storage holds (T168)", async () => {
  const f = fake("granted");
  f.saved.set("settings.notify.muted", JSON.stringify([JSON.stringify(["local", "a1"])]));
  const n = createNotify(f.api, f.store);
  await tick();
  expect(n.muted("local", "a1")).toBe(true);
  f.store.setItem = () => Promise.reject(new Error("disk full"));
  let failure = "";
  await n.mute("local", "a2", true).catch((e) => (failure = String(e)));
  expect(failure).toBe("Error: disk full");
  expect(n.muted("local", "a2")).toBe(false);
  expect(n.muted("local", "a1")).toBe(true);
});

test("a notification waits for the muted list: a run of a muted automation that ends before the list is read sends nothing (T168)", async () => {
  const f = fake("granted");
  f.saved.set("settings.notify.muted", JSON.stringify([JSON.stringify(["local", "a1"])]));
  let release = () => {};
  const read = f.store.getItem;
  f.store.getItem = (k: string) => (k === "settings.notify.muted" ? new Promise((r) => (release = () => r(read(k)))) : read(k));
  const run = { ...base, id: "r1", automation: "a1" } as Session;
  const w = watched(f, [run]);
  await tick();
  w.machines.set(local([{ ...run, ended: 2, attention: "done" }]));
  await tick();
  release();
  await tick();
  expect(f.shown.length).toBe(0);
});

test("after a failed first read a mute reads the list again before it saves, and keeps the automations already muted; a read that fails again saves nothing (T168)", async () => {
  const f = fake("granted");
  f.saved.set("settings.notify.muted", JSON.stringify([JSON.stringify(["local", "a1"])]));
  const read = f.store.getItem;
  let fails = 1;
  f.store.getItem = (k: string) => (k === "settings.notify.muted" && fails-- > 0 ? Promise.reject(new Error("locked")) : read(k));
  const n = createNotify(f.api, f.store);
  await tick();
  expect(n.muted("local", "a1")).toBe(false);
  await n.mute("local", "a2", true);
  expect(JSON.parse(f.saved.get("settings.notify.muted")!)).toEqual([JSON.stringify(["local", "a1"]), JSON.stringify(["local", "a2"])]);
  const g = fake("granted");
  g.saved.set("settings.notify.muted", "[]");
  g.store.getItem = (k: string) => (k === "settings.notify.muted" ? Promise.reject(new Error("locked")) : Promise.resolve(null));
  const m = createNotify(g.api, g.store);
  await tick();
  let failure = "";
  await m.mute("local", "a2", true).catch((e) => (failure = String(e)));
  expect(failure).toBe("Error: locked");
  expect(g.saved.get("settings.notify.muted")).toBe("[]");
  expect(m.muted("local", "a2")).toBe(false);
});

test("after a failed first read a notification reads the list again, so a muted automation stays muted; while reads keep failing it notifies (T168)", async () => {
  const f = fake("granted");
  f.saved.set("settings.notify.muted", JSON.stringify([JSON.stringify(["local", "a1"])]));
  const read = f.store.getItem;
  let fails = 1;
  f.store.getItem = (k: string) => (k === "settings.notify.muted" && fails-- > 0 ? Promise.reject(new Error("locked")) : read(k));
  const run = { ...base, id: "r1", automation: "a1" } as Session;
  const w = watched(f, [run]);
  await tick();
  w.machines.set(local([{ ...run, ended: 2, attention: "done" }]));
  await tick();
  w.machines.set(local([{ ...run, ended: 2, attention: "done", permits: ["p"] }]));
  await tick();
  expect(f.shown.length).toBe(0);
  const g = fake("granted");
  g.store.getItem = (k: string) => (k === "settings.notify.muted" ? Promise.reject(new Error("locked")) : Promise.resolve(null));
  const v = watched(g, [run]);
  await tick();
  v.machines.set(local([{ ...run, ended: 2, attention: "done" }]));
  await tick();
  expect(g.shown.length).toBe(1);
});

test("T208: a push that replaces one session looks at that one only", async () => {
  const f = fake("granted");
  let reads = 0;
  const still = Object.defineProperty({ ...base, id: "s2" }, "permits", { get: () => (reads++, []), enumerable: true }) as Session;
  const w = watched(f, [base, still]);
  await tick();
  const before = reads;
  w.machines.set(local([{ ...base, permits: ["p1"] }, still]));
  await tick();
  expect([f.shown.length, reads]).toEqual([1, before]);
});
