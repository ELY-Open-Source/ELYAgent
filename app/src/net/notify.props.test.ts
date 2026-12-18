import { signal, type ShowNotificationOptions } from "nsh";
import { t } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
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
