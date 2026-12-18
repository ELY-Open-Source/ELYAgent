import { expect, test } from "nsh/test";
import type { Automation } from "../protocol/Automation";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Session } from "../protocol/Session";
import { busyRun, clock, fromForm, isRun, nextText, planned, ruleText, runsOf, runTime, toForm } from "./model";

const auto = (over: Partial<Automation> = {}): Automation => ({
  id: "a1",
  name: "Nightly",
  prompt: "run the tests",
  dir: "/repo",
  agent: "claude",
  goal: false,
  rule: { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] },
  enabled: true,
  creator: { kind: "person" },
  ...over,
});
const entry = (a: Automation): AutomationEntry => ({ automation: a, next: null });
const run = (over: Partial<Session>): Session => ({ id: "r", dir: "/repo", agent: "claude", title: "t", status: "running", goal: false, created: 1, active: 1, rev: 1, automation: "a1", ...over });
const NOW = new Date(2026, 11, 18, 10, 30);

test("rule text: once, every N minutes, every day, weekdays and listed days (T129)", () => {
  expect(ruleText({ kind: "once", at: "2026-12-24T08:05" })).toBe("Once 2026-12-24 08:05");
  expect(ruleText({ kind: "every", minutes: 15 })).toBe("Every 15 min");
  expect(ruleText({ kind: "daily", at: "07:00" })).toBe("Daily 07:00");
  expect(ruleText({ kind: "daily", at: "07:00", days: [1, 2, 3, 4, 5, 6, 7] })).toBe("Daily 07:00");
  expect(ruleText({ kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] })).toBe("Weekdays 09:00");
  expect(ruleText({ kind: "daily", at: "09:00", days: [1, 3, 7] })).toBe("Mon, Wed, Sun 09:00");
});

test("next run text: none, due when its time has come, and in so long with under a minute shown as 1m (T129)", () => {
  const now = 1_000_000_000;
  expect(nextText(null, now)).toBe("Not scheduled");
  expect(nextText(now, now)).toBe("Due now");
  expect(nextText(now - 5, now)).toBe("Due now");
  expect(nextText(now + 20_000, now)).toBe("In 1m");
  expect(nextText(now + 5 * 60_000, now)).toBe("In 5m");
  expect(nextText(now + 3 * 3_600_000, now)).toBe("In 3h");
});

test("the form keeps the id, switch, creator and level while agent and model stay, and drops the level when either changes (T129)", () => {
  const base = auto({ model: "opus", level: "high", creator: { kind: "session", id: "s9" }, enabled: false, permission: "ask", goal: true });
  const form = toForm(base, { dir: "", agent: null, model: null, permission: "auto" }, NOW);
  expect(fromForm(form, base)).toEqual({ automation: base });
  const other = fromForm({ ...form, model: "sonnet" }, base);
  expect("automation" in other && other.automation.level).toBe(undefined);
  expect("automation" in other && other.automation.model).toBe("sonnet");
  const cleared = fromForm({ ...form, model: null }, base);
  expect("automation" in cleared && "model" in cleared.automation).toBe(false);
});

test("a new automation's form starts from the draft's folder, agent and model, daily, the next whole hour (T129)", () => {
  const form = toForm(null, { dir: "/w", agent: "codex", model: "m", permission: "plan" }, NOW);
  expect(form).toEqual({ name: "", prompt: "", dir: "/w", agent: "codex", model: "m", permission: "plan", goal: false, kind: "daily", date: "2026-12-18", time: "11:00", minutes: "60", days: [] });
});

test("the form names the first wrong field as Core checks it: name and prompt trimmed as Rust trims, folder, agent, date in Core's years, time, minutes; a past one-time run is left to Core (T129)", () => {
  const base = auto();
  const ok = toForm(base, { dir: "", agent: null, model: null, permission: "auto" }, NOW);
  const bad = (change: Partial<typeof ok>) => {
    const r = fromForm({ ...ok, ...change }, base);
    return "invalid" in r ? r.invalid : null;
  };
  expect(bad({ name: "  " })).toBe("automations.invalid.name");
  expect(bad({ prompt: " \n" })).toBe("automations.invalid.prompt");
  expect(bad({ dir: "" })).toBe("automations.invalid.folder");
  expect(bad({ agent: null })).toBe("automations.invalid.agent");
  expect(bad({ kind: "once", date: "2026-02-30" })).toBe("automations.invalid.date");
  expect(bad({ kind: "once", date: "2027-1-01" })).toBe("automations.invalid.date");
  expect(bad({ kind: "once", date: "2027-01-01", time: "24:00" })).toBe("automations.invalid.time");
  expect(bad({ kind: "daily", time: "9:00" })).toBe("automations.invalid.time");
  expect(bad({ kind: "every", minutes: "4" })).toBe("automations.invalid.minutes");
  expect(bad({ kind: "every", minutes: "525601" })).toBe("automations.invalid.minutes");
  expect(bad({ kind: "every", minutes: "1e3" })).toBe("automations.invalid.minutes");
  expect(bad({ kind: "once", date: "2020-01-01", time: "10:30" })).toBeNull();
  expect(bad({ kind: "once", date: "1970-12-31", time: "10:30" })).toBe("automations.invalid.date");
  expect(bad({ kind: "once", date: "9998-01-01", time: "09:00" })).toBe("automations.invalid.date");
  expect(bad({ kind: "once", date: "9997-12-31", time: "09:00" })).toBeNull();
  expect(bad({ name: "\u0085" })).toBe("automations.invalid.name");
  expect(bad({ prompt: "\u3000\u2028" })).toBe("automations.invalid.prompt");
  expect(bad({ prompt: "\uFEFF" })).toBeNull();
  const days = fromForm({ ...ok, days: [7, 1, 7, 3] }, base);
  expect("automation" in days && days.automation.rule).toEqual({ kind: "daily", at: "09:00", days: [1, 3, 7] });
  const named = fromForm({ ...ok, name: "  Nightly build " }, base);
  expect("automation" in named && named.automation.name).toBe("Nightly build");
  const bom = fromForm({ ...ok, name: "\uFEFFabc" }, base);
  expect("automation" in bom && bom.automation.name).toBe("\uFEFFabc");
});

test("runs: a session of an automation that still exists is a run; the busy run is the running one in the folder, not the one asking (T129)", () => {
  const entries = [entry(auto())];
  expect(isRun(run({}), entries)).toBe(true);
  expect(isRun(run({ automation: "gone" }), entries)).toBe(false);
  expect(isRun(run({ automation: undefined }), entries)).toBe(false);
  const sessions = [run({ id: "idle", status: "waiting" }), run({ id: "other", dir: "/elsewhere" }), run({ id: "plain", automation: undefined }), run({ id: "held" })];
  expect(busyRun(sessions, entries, "/repo", null)?.session.id).toBe("held");
  expect(busyRun(sessions, entries, "/repo", null)?.automation.name).toBe("Nightly");
  expect(busyRun(sessions, entries, "/repo", "held")).toBeNull();
  expect(busyRun(sessions, [], "/repo", null)).toBeNull();
});

test("planned runs in the next 24 hours: every N repeats from its next run, a due run sits at now, others once; off, unscheduled and later ones left out (T130)", () => {
  const now = NOW.getTime();
  const min = 60_000;
  const at = (a: Automation, next: number | null): AutomationEntry => ({ automation: a, next });
  const out = planned(
    [
      at(auto({ id: "e", name: "Every", rule: { kind: "every", minutes: 360 } }), now + 30 * min),
      at(auto({ id: "d", name: "Daily" }), now + 60 * min),
      at(auto({ id: "o", name: "Off", enabled: false }), now + 60 * min),
      at(auto({ id: "n", name: "None" }), null),
      at(auto({ id: "l", name: "Later" }), now + 25 * 60 * min),
      at(auto({ id: "w", name: "Waiting", rule: { kind: "every", minutes: 600 } }), now - 700 * min),
    ],
    now,
  );
  expect(out.map((r) => [r.name, (r.at - now) / min])).toEqual([
    ["Waiting", 0],
    ["Every", 30],
    ["Daily", 60],
    ["Every", 390],
    ["Waiting", 500],
    ["Every", 750],
    ["Every", 1110],
    ["Waiting", 1100],
  ].sort((x, y) => (x[1] as number) - (y[1] as number)));
  expect(planned([at(auto({ rule: { kind: "every", minutes: 5 } }), now)], now).length).toBe(289);
});

test("run times: today's by clock, earlier ones with month/day; runs latest first (T130)", () => {
  expect(clock(new Date(2026, 11, 18, 7, 5).getTime())).toBe("07:05");
  expect(runTime(new Date(2026, 11, 18, 9, 0).getTime(), NOW.getTime())).toBe("Today 09:00");
  expect(runTime(new Date(2026, 11, 17, 23, 59).getTime(), NOW.getTime())).toBe("12/17 23:59");
  const sessions = [run({ id: "a", created: 1 }), run({ id: "b", created: 3 }), run({ id: "c", created: 2, automation: "other" }), run({ id: "d", created: 2 })];
  expect(runsOf(sessions, "a1").map((s) => s.id)).toEqual(["b", "d", "a"]);
});

test("a daily rule's later runs come from its Core: those after now and within the day are planned, none are made up (T130)", () => {
  const now = NOW.getTime();
  const hour = 3_600_000;
  const daily = (next: number, later?: number[]) => planned([{ automation: auto({ rule: { kind: "daily", at: "10:00" } }), next, later }], now).map((r) => r.at - now);
  expect(daily(now - hour / 2, [now + 23.5 * hour, now + 47.5 * hour])).toEqual([0, 23.5 * hour]);
  expect(daily(now - 30 * hour, [now - 6 * hour, now + 18 * hour])).toEqual([0, 18 * hour]);
  expect(daily(now + hour)).toEqual([hour]);
  expect(planned([{ automation: auto({ rule: { kind: "once", at: "2026-12-18T10:45" } }), next: now + 15 * 60_000 }], now).length).toBe(1);
});
