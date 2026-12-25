import { expect, open, test } from "nsh/test";
import { COMMANDS, createShortcuts, type SendKey } from "./shortcuts";

const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const breathe = () => new Promise((done) => setTimeout(done, 0));
test("I66 exhaustive: on each desktop system every pair of commands stored with one keystroke, every command stored with every default, and every assignment over the default table leave no two commands sharing a keystroke and move only the command asked about and the one that gave way", async () => {
  for (const os of ["windows", "linux", "macos"] as const) {
    const app = await open("./Table.props.fixture.tsx", { width: 400, height: 300, platform: os });
    await app.waitUntil(() => Boolean(app.accessibility("id:found")!.label), { timeout: 60_000 });
    expect(JSON.parse(app.accessibility("id:found")!.label!)).toEqual({ os, pairs: 406, assigned: 29 * 18, wrong: [] });
    app.dispose();
  }
}, 120_000);

type Step = "enter" | "mod-enter" | "reset" | `${"ok" | "no"}${number}`;
/** Where the read of the stored value stands: on its way, brought it, or refused. */
type Read = "out" | "ok" | "refused";

/** How many orders of up to `left` more steps there are with `saves` on their way: three choices, and each read and save out landing or failing. A choice after a refused read reads again, one after the value came is saved, and those before are saved once as it comes. */
function orders(left: number, read: Read, saves: number, chosen: boolean): number {
  if (left === 0) return 1;
  const choice = 3 * orders(left - 1, read === "refused" ? "out" : read, saves + (read === "ok" ? 1 : 0), true);
  const lands = read === "out" ? orders(left - 1, "ok", saves + (chosen ? 1 : 0), chosen) + orders(left - 1, "refused", saves, chosen) : 0;
  return 1 + choice + lands + (saves && 2 * saves * orders(left - 1, read, saves - 1, chosen));
}

test("I81 exhaustive: over every order of up to 6 choices, resets, and saves and reads landing or refused, for every stored value, the shown key is the last chosen, else the one read, else enter; nothing is saved before a read brought the stored value; and its error is the last read's refusal until one brings it, then the last save's failure, else the bad value's", async () => {
  let cases = 0;
  const run = async (stored: string | null, steps: readonly Step[]): Promise<number> => {
    const pending: { save: number | null; value: string; done: (ok: boolean) => void }[] = [];
    let saves = 0;
    const s = createShortcuts({
      getItem: (k) => (k === "settings.sendKey" ? new Promise((done, fail) => pending.push({ save: null, value: "", done: (ok) => (ok ? done(stored) : fail(new Error("read"))) })) : Promise.resolve(null)),
      setItem: (k, value) => (k === "settings.sendKey" ? new Promise<void>((done, fail) => pending.push({ save: ++saves, value, done: (ok) => (ok ? done() : fail(new Error("save"))) })) : Promise.resolve()),
    });
    let chosen: SendKey | null = null;
    let read: Read = "out";
    let [refused, failed, due] = [false, false, 0];
    for (const step of steps) {
      if (step === "enter" || step === "mod-enter" || step === "reset") {
        chosen = step === "reset" ? "enter" : step;
        if (step === "reset") s.reset();
        else s.setSend(step);
        if (read === "refused") read = "out";
        else if (read === "ok") (due++, (failed = false));
      } else {
        const [p] = pending.splice(Number(step.slice(2)), 1);
        const ok = step.startsWith("ok");
        p.done(ok);
        if (p.save !== null) failed ||= !ok && p.save === due;
        else if (!ok) [read, refused] = ["refused", true];
        else {
          read = "ok";
          if (chosen !== null) due++;
        }
      }
      await settle();
      const at = `${stored}: ${steps}`;
      const error = read !== "ok" ? refused : due > 0 ? failed : stored === "space";
      const known = read === "ok" && (stored === "enter" || stored === "mod-enter") ? stored : null;
      expect([at, s.send(), s.sendError() !== null, s.error(), saves]).toEqual([at, chosen ?? known ?? "enter", error, null, due]);
      expect([at, pending.filter((p) => p.save === null).length, pending.findLast((p) => p.save === due)?.value ?? chosen]).toEqual([at, read === "out" ? 1 : 0, chosen]);
    }
    cases++;
    return pending.length;
  };
  const walk = async (stored: string | null, steps: readonly Step[]): Promise<void> => {
    const waiting = await run(stored, steps);
    if (steps.length < 4) await breathe();
    if (steps.length === 6) return;
    for (const next of ["enter", "mod-enter", "reset"] as const) await walk(stored, [...steps, next]);
    for (let i = 0; i < waiting; i++) for (const how of ["ok", "no"] as const) await walk(stored, [...steps, `${how}${i}` as Step]);
  };
  const error = console.error;
  console.error = () => {};
  try {
    for (const stored of [null, "enter", "mod-enter", "space"]) await walk(stored, []);
  } finally {
    console.error = error;
  }
  expect(cases).toBe(4 * orders(6, "out", 0, false));
}, 240_000);

const STORED = [{}, { pin: "mod+enter" }, { pin: "enter" }, { pin: "alt+x", new: "alt+x" }, { nope: "f3", archive: "alt+x" }] as const;
const SENDS = [null, "enter", "mod-enter", "space"] as const;
const CHANGES = ["new mod+enter", "pin mod+enter", "pin alt+x", "pin -", "send enter", "send mod-enter", "reset"] as const;

/** How the reads of one part go: brought at once, refused once, or refused each time. */
const WAYS = ["ok", "again", "never"] as const;
type Way = (typeof WAYS)[number];

test("I66 I81 exhaustive: for every stored table, send key and up to 2 changes of the user's, wherever the two first reads land or are refused among them, the table, the send key, their errors and what storage is left with are as if both reads had landed first, and no command holds the send key's keystroke; a part no read brought is left in storage as it was and says so, and so is the other one where no change touched it", async () => {
  let [cases, left] = [0, 0];
  type Out = { shown: string; whole: boolean };
  const run = async (table: (typeof STORED)[number], send: (typeof SENDS)[number], steps: readonly string[], ways: { table: Way; send: Way }): Promise<Out> => {
    const saved = new Map<string, string>([["settings.shortcuts", JSON.stringify(table)], ...(send === null ? [] : [["settings.sendKey", send] as const])]);
    const was = new Map(saved);
    const land = new Map<string, () => void>();
    const brought = { table: false, send: false };
    const asked = { table: 0, send: 0 };
    const s = createShortcuts({
      getItem: (k) => {
        const part = k === "settings.sendKey" ? "send" : "table";
        const [held, first] = [saved.get(k) ?? null, ++asked[part] === 1];
        return new Promise((done, fail) => {
          const end = () => (ways[part] === "ok" || (ways[part] === "again" && !first) ? ((brought[part] = true), done(held)) : fail(new Error("busy")));
          // Only the first read waits for its step; one asked for again ends at once.
          if (first) land.set(`read ${part}`, end);
          else end();
        });
      },
      setItem: async (k, v) => void saved.set(k, v),
    });
    for (const step of steps) {
      const [what, to] = step.split(" ");
      if (what === "read") land.get(step)!();
      else if (what === "reset") s.reset();
      else if (what === "send") s.setSend(to as SendKey);
      else s.assign(what as "pin" | "new", to === "-" ? null : to);
      await settle();
    }
    cases++;
    const at = JSON.stringify([table, send, steps, ways]);
    const made = steps.filter((x) => !x.startsWith("read "));
    const whole = brought.table && brought.send;
    if (!whole) {
      left++;
      for (const [part, key] of [["table", "settings.shortcuts"], ["send", "settings.sendKey"]] as const) if (!brought[part]) expect([at, part, saved.get(key), (part === "send" ? s.sendError() : s.error()) !== null]).toEqual([at, part, was.get(key), true]);
      if (!made.length) expect([at, [...saved]]).toEqual([at, [...was]]);
      const kept = JSON.parse(saved.get("settings.shortcuts")!);
      if ("archive" in table && !made.some((x) => x === "reset" || x.endsWith("alt+x"))) expect([at, kept.archive]).toEqual([at, "alt+x"]);
      if ("pin" in table && table.pin === "enter" && !made.some((x) => x === "reset" || x === "send enter" || x.startsWith("pin")) && made.join() !== "send mod-enter,new mod+enter") expect([at, kept.pin]).toEqual([at, "enter"]);
      const [last, to] = made.at(-1)?.split(" ") ?? [];
      if (last === "send") expect([at, s.send()]).toEqual([at, to]);
      else if (last === "pin" || last === "new") expect([at, s.keys(last)]).toEqual([at, to === "-" ? null : to]);
      return { shown: "", whole };
    }
    const stroke = s.send() === "enter" ? "enter" : "mod+enter";
    expect([at, COMMANDS.filter((id) => s.keys(id) === stroke)]).toEqual([at, []]);
    const again = createShortcuts({ getItem: async (k) => saved.get(k) ?? null, setItem: async () => {} });
    await settle();
    return { whole, shown: JSON.stringify({ table: COMMANDS.map((id) => s.keys(id)), send: s.send(), error: s.error() !== null, sendError: s.sendError() !== null, left: [COMMANDS.map((id) => again.keys(id)), again.send()] }) };
  };
  const error = console.error;
  console.error = () => {};
  try {
    for (const table of STORED) {
      for (const send of SENDS) {
        for (const made of [[], ...CHANGES.map((a) => [a]), ...CHANGES.flatMap((a) => CHANGES.map((b) => [a, b]))]) {
          await breathe();
          const want = await run(table, send, ["read table", "read send", ...made], { table: "ok", send: "ok" });
          for (const ways of WAYS.flatMap((table) => WAYS.map((send) => ({ table, send })))) {
            // With 2 changes at most one of the parts is refused.
            if (made.length === 2 && ways.table !== "ok" && ways.send !== "ok") continue;
            for (let i = 0; i <= made.length; i++) {
              for (let j = 0; j <= made.length + 1; j++) {
                const steps: string[] = [...made];
                steps.splice(i, 0, "read table");
                steps.splice(j, 0, "read send");
                const got = await run(table, send, steps, ways);
                if (got.whole) expect([JSON.stringify([table, send, steps, ways]), got.shown]).toEqual([JSON.stringify([table, send, steps, ways]), want.shown]);
              }
            }
          }
        }
      }
    }
  } finally {
    console.error = error;
  }
  // Per table and send key: with 0, 1 and 2 changes (1, 7 and 49 ways) the two reads land in 2, 2 × 3 and 3 × 4 places, in 9, 9 and 5 ways, and once first of all.
  expect(cases).toBe(5 * 4 * (1 * (2 * 9 + 1) + 7 * (6 * 9 + 1) + 49 * (12 * 5 + 1)));
  expect(left > 1000).toBe(true);
}, 300_000);

test("I66: a change made before the table is read is not saved over what storage holds, so a quit at that moment loses no stored keystroke", async () => {
  const saved = new Map([["settings.shortcuts", JSON.stringify({ archive: "alt+x" })]]);
  let land!: () => void;
  const s = createShortcuts({ getItem: (k) => (k === "settings.shortcuts" ? new Promise((done) => (land = () => done(saved.get(k)!))) : Promise.resolve(null)), setItem: async (k, v) => void saved.set(k, v) });
  await settle();
  s.assign("pin", "f3");
  await settle();
  expect([s.keys("pin"), saved.get("settings.shortcuts")]).toEqual(["f3", JSON.stringify({ archive: "alt+x" })]);
  land();
  await settle();
  expect([s.keys("pin"), s.keys("archive"), JSON.parse(saved.get("settings.shortcuts")!)]).toEqual(["f3", "alt+x", { archive: "alt+x", pin: "f3" }]);
});
