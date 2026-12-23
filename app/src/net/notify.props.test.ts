import { signal, type NotificationPermission, type ShowNotificationOptions } from "nsh";
import { t } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import type { ThreadSelection } from "../tree/model";
import { createNotify, notifyId, type NotifyApi } from "./notify";

const tick = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const BODY = { approval: "notify.approval", input: "notify.input", failed: "notify.failed", plan: "notify.plan", done: "notify.done" } as const;
const MACHINES = ["a", "b"];
const IDS = ["s1", "s2"];

test("I58 property: one notification per new permit and per rise of ended with attention, none on first sight or while viewed, and a press opens only a listed session", async () => {
  await forAll(150, async (rng, log) => {
    const shown: ShowNotificationOptions[] = [];
    const pressed: { on: ((p: { id: string }) => void) | null } = { on: null };
    const api: NotifyApi = {
      permission: async () => "granted",
      requestPermission: async () => "granted",
      show: async (o) => {
        shown.push(o);
        return true;
      },
      on: (_e, l) => {
        pressed.on = l;
        return () => (pressed.on = null);
      },
    };
    const n = createNotify(api, { getItem: async () => null, setItem: async () => {} });
    const live = new Map<string, Session>();
    const publish = () =>
      MACHINES.map((m) => ({ machine: { id: m, name: m, online: true }, sessions: IDS.flatMap((id) => (live.has(`${m}/${id}`) ? [live.get(`${m}/${id}`)!] : [])) })) as MachineSessions[];
    const machines = signal(publish());
    const viewing = new Set<string>();
    const opened: string[] = [];
    n.watch({ machines, listed: () => true, viewing: (m, s) => viewing.has(`${m}/${s}`), selected: () => null, open: (sel) => opened.push(`${sel.machine}/${sel.session}`) });
    await tick();
    const expected: { id: string; body: string }[] = [];
    let permit = 0;
    for (let step = 0; step < 30; step++) {
      const key = `${rng.pick(MACHINES)}/${rng.pick(IDS)}`;
      const [m, id] = key.split("/");
      const prev = live.get(key);
      const op = rng.int(0, 5);
      if (op === 0) {
        if (prev) live.delete(key);
        else live.set(key, { id, dir: "/w", agent: "stub", title: `t ${key}`, status: "idle", goal: false, created: 1, ended: rng.int(0, 3), attention: rng.pick(["done", "input", null]), permits: rng.bool() ? [`p${++permit}`] : [], rev: 1 } as unknown as Session);
        log.push(`${prev ? "remove" : "add"} ${key}`);
      } else if (op === 1 && prev) {
        const permits = [...(prev.permits ?? []).filter(() => rng.bool()), ...(rng.bool() ? [`p${++permit}`] : [])];
        live.set(key, { ...prev, permits });
        if (permits.some((p) => !(prev.permits ?? []).includes(p)) && !viewing.has(key)) expected.push({ id: notifyId({ machine: m, session: id }), body: t(BODY.approval) });
        log.push(`permits ${key} ${permits.join(",")}`);
      } else if (op === 2 && prev) {
        const ended = (prev.ended ?? 0) + rng.int(0, 1);
        const attention = rng.pick(["input", "failed", "plan", "done", null] as const);
        live.set(key, { ...prev, ended, attention });
        if (ended > (prev.ended ?? 0) && attention && !viewing.has(key)) expected.push({ id: notifyId({ machine: m, session: id }), body: t(BODY[attention]) });
        log.push(`end ${key} ${ended} ${attention}`);
      } else if (op === 3) {
        if (viewing.has(key)) viewing.delete(key);
        else viewing.add(key);
        log.push(`viewing ${key} ${viewing.has(key)}`);
        continue;
      } else if (op === 4) {
        const before = opened.length;
        pressed.on?.({ id: notifyId({ machine: m, session: id }) });
        expect(opened.slice(before)).toEqual(prev ? [key] : []);
        log.push(`press ${key}`);
        continue;
      } else continue;
      machines.set(publish());
      await tick();
      expect(shown.map((o) => ({ id: o.id, body: o.body }))).toEqual(expected);
    }
  });
}, 120_000);

test("I58 property: the switch starts from the stored value, on when none is stored or the read fails; once overlapping saves settle it shows what storage holds, or on while the read failed and no save has succeeded", async () => {
  await forAll(200, async (rng, log) => {
    let disk = rng.pick([null, "on", "off"]);
    const readFails = rng.int(0, 3) === 0;
    let wrote = false;
    const asked: string[] = [];
    const pending: { value: string; settle: (ok: boolean) => void }[] = [];
    const store = {
      getItem: async () => {
        if (readFails) throw new Error("disk");
        return disk;
      },
      setItem: (_k: string, value: string) =>
        new Promise<void>((resolve, reject) =>
          pending.push({
            value,
            settle: (ok) => {
              if (!ok) return reject(new Error("disk full"));
              disk = value;
              wrote = true;
              resolve();
            },
          }),
        ),
    };
    const api: NotifyApi = { permission: async () => "granted", requestPermission: async () => "granted", show: async () => true, on: () => () => {} };
    const n = createNotify(api, store);
    await tick();
    log.push(`stored ${disk}${readFails ? " (read fails)" : ""}`);
    const shown = () => (readFails && !wrote ? true : disk !== "off");
    expect(n.wanted()).toBe(shown());
    for (let round = 0; round < 3; round++) {
      const sets = rng.int(1, 4);
      let failed = false;
      const done: Promise<void>[] = [];
      for (let i = 0; i < sets; i++) {
        const on = rng.bool();
        done.push(n.set(on));
        asked.push(on ? "on" : "off");
        expect(n.wanted()).toBe(on);
        log.push(`set ${on}`);
      }
      for (let i = 0; i < sets; i++) {
        await tick();
        const ok = rng.int(0, 2) !== 0;
        failed ||= !ok;
        const save = pending.shift()!;
        expect(save.value).toBe(asked.shift());
        save.settle(ok);
        log.push(`save ${i} ${ok ? "ok" : "fails"}`);
      }
      await Promise.all(done);
      expect(pending.length).toBe(0);
      expect(n.wanted()).toBe(shown());
      expect(n.error() !== null).toBe(failed);
    }
  });
}, 60_000);

test("I58 property: the system is read once at the start and once per turning on, and prompted only while undecided and still on; an event seen while it answers is shown once if it is allowed and the event still stands, unviewed, with the switch on; a waiting press opens only what its machine lists on this connection, unless the user picks another first", async () => {
  await forAll(300, async (rng, log) => {
    type Held = { kind: "read" | "prompt"; done: (v: NotificationPermission) => void; fail: (e: Error) => void };
    /** One question to the system, from its read to its answer; `events` wait for it. */
    type Question = { request: boolean; answer: NotificationPermission | null | undefined; events: Waiting[] };
    type Waiting = { key: string; body: string; stands: (s: Session) => boolean };
    let system = rng.pick(["granted", "default", "default", "denied"] as const) as NotificationPermission;
    const held: Held[] = [];
    const hold = (kind: Held["kind"]) => new Promise<NotificationPermission>((done, fail) => held.push({ kind, done, fail }));
    const shown: string[] = [];
    let press: ((p: { id: string }) => void) | null = null;
    const api: NotifyApi = {
      permission: () => hold("read"),
      requestPermission: () => hold("prompt"),
      show: async (o) => {
        shown.push(`${o.id} ${o.body}`);
        return true;
      },
      on: (_e, l) => {
        press = l;
        return () => (press = null);
      },
    };
    let on = rng.int(0, 3) !== 0;
    const n = createNotify(api, { getItem: async (k) => (k === "settings.notify" && !on ? "off" : null), setItem: async () => {} });
    const live = new Map<string, Session>();
    for (const m of MACHINES) live.set(`${m}/s1`, { id: "s1", title: "t", ended: 1, attention: null, permits: [] } as unknown as Session);
    const publish = () => MACHINES.map((m) => ({ machine: { id: m, name: m, online: true }, sessions: IDS.flatMap((id) => live.get(`${m}/${id}`) ?? []) })) as unknown as MachineSessions[];
    const machines = signal(publish());
    const listed = signal<ReadonlySet<string>>(new Set(MACHINES));
    const selected = signal<ThreadSelection | null>(null);
    const viewing = new Set<string>();
    const opened: string[] = [];
    n.watch({ machines, listed: (m) => listed().has(m), viewing: (m, s) => viewing.has(`${m}/${s}`), selected: () => selected(), open: (sel) => opened.push(`${sel.machine}/${sel.session}`) });
    await tick();
    log.push(`system ${system}, switch ${on}`);

    const questions: Question[] = [{ request: on, answer: undefined, events: [] }];
    /** The question each held call belongs to, in the order they were made. */
    const owner: Question[] = [questions[0]];
    const want: string[] = [];
    const wantOpened: string[] = [];
    let waiting: { machine: string; key: string } | null = null;
    let permit = 0;
    const deliver = (w: Waiting, answer: NotificationPermission | null) => {
      const s = live.get(w.key);
      const [machine, session] = w.key.split("/");
      if (answer === "granted" && on && s && w.stands(s) && !viewing.has(w.key)) want.push(`${notifyId({ machine, session })} ${w.body}`);
    };
    const resolvePress = () => {
      if (!waiting || !listed().has(waiting.machine)) return;
      if (live.has(waiting.key)) wantOpened.push(waiting.key);
      waiting = null;
    };
    const seen = (key: string, w: Omit<Waiting, "key">) => {
      if (!on) return;
      const q = questions[questions.length - 1];
      if (q.answer === undefined) q.events.push({ key, ...w });
      else deliver({ key, ...w }, q.answer);
    };
    for (let step = 0; step < 30; step++) {
      // Half the steps touch a session whose event still waits, so events also stop standing before the answer.
      const due = questions.flatMap((q) => (q.answer === undefined ? q.events : []));
      const key = due.length && rng.bool() ? rng.pick(due).key : `${rng.pick(MACHINES)}/${rng.pick(IDS)}`;
      const [m, id] = key.split("/");
      const prev = live.get(key);
      const op = rng.pick([0, 0, 3, 4, 4, 4, 5, 5, 5, 6, 7, 8, 9]);
      if (op === 0) {
        if (!held.length) continue;
        const i = rng.int(0, held.length - 1);
        const [h] = held.splice(i, 1);
        const [q] = owner.splice(i, 1);
        let answer: NotificationPermission | null = null;
        if (rng.int(0, 7) === 0) h.fail(new Error("no answer"));
        else {
          if (h.kind === "prompt") system = rng.pick(["granted", "granted", "denied"] as const);
          answer = system;
          h.done(answer);
        }
        log.push(`${h.kind} ${answer ?? "fails"}`);
        await tick();
        if (h.kind === "read" && answer === "default" && q.request && on) owner.push(q);
        else {
          q.answer = answer;
          for (const w of q.events) deliver(w, answer);
        }
      } else if (op === 3) {
        on = rng.int(0, 2) !== 0;
        void n.set(on);
        if (on) {
          questions.push({ request: true, answer: undefined, events: [] });
          owner.push(questions[questions.length - 1]);
        }
        log.push(`switch ${on}`);
      } else if (op === 4) {
        const next = { ...(prev ?? { id, title: "t", ended: 1, attention: null }), permits: [...(prev?.permits ?? []).filter(() => rng.bool()), ...(rng.bool() ? [`p${++permit}`] : [])] } as unknown as Session;
        live.set(key, next);
        const fresh = (next.permits ?? []).filter((p) => !(prev?.permits ?? []).includes(p));
        if (prev && fresh.length) seen(key, { body: t(BODY.approval), stands: (s) => fresh.some((p) => (s.permits ?? []).includes(p)) });
        machines.set(publish());
        log.push(`permits ${key} [${next.permits}]`);
      } else if (op === 5) {
        if (!prev) continue;
        const ended = (prev.ended ?? 0) + rng.int(0, 1);
        const attention = rng.pick(["input", "done", null] as const);
        live.set(key, { ...prev, ended, attention });
        if (ended > (prev.ended ?? 0) && attention) seen(key, { body: t(BODY[attention]), stands: (s) => s.ended === ended && s.attention === attention });
        machines.set(publish());
        log.push(`end ${key} ${ended} ${attention}`);
      } else if (op === 6) {
        if (rng.bool()) {
          if (viewing.has(key)) viewing.delete(key);
          else viewing.add(key);
          log.push(`viewing ${key} ${viewing.has(key)}`);
        } else if (live.delete(key)) {
          machines.set(publish());
          log.push(`delete ${key}`);
        }
      } else if (op === 7) {
        waiting = { machine: m, key };
        press!({ id: notifyId({ machine: m, session: id }) });
        resolvePress();
        log.push(`press ${key}`);
      } else if (op === 8) {
        const next = new Set(listed());
        if (!next.delete(m)) next.add(m);
        listed.set(next);
        resolvePress();
        log.push(`${m} ${next.has(m) ? "listed" : "away"}`);
      } else {
        const now: ThreadSelection = { machine: m, session: id, thread: "main" };
        const same = selected()?.machine === m && selected()?.session === id;
        selected.set(now);
        if (!same) waiting = null;
        log.push(`pick ${key}`);
      }
      await tick();
      expect([log.join(), held.length, shown, opened]).toEqual([log.join(), owner.length, want, wantOpened]);
      expect([log.join(), n.wanted(), n.settled()]).toEqual([log.join(), on, questions[0].answer !== undefined]);
    }
  });
}, 60_000);
