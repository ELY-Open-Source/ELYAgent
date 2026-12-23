import { expect, test } from "nsh/test";
import type { Automation } from "../protocol/Automation";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Session } from "../protocol/Session";
import { newDraft } from "../session/draft";
import { createAutomations } from "./view";
import { busyRun, clock, fromForm, isRun, ruleText, runsOf, runTime, toForm, weekBlocks } from "./model";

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
  // T208: with the first automations.list failed no list says which automations exist, so every session one made counts.
  expect([isRun(run({}), [], true), isRun(run({ automation: undefined }), [], true), isRun(run({ automation: "gone" }), entries, true)]).toEqual([true, false, false]);
  expect(busyRun(sessions, [], "/repo", null, true)).toEqual({ session: sessions[3], automation: { name: sessions[3].title } });
});

test("week blocks to the end of the sixth day: an every-N rule is one block a day from its first run there to its last, a due run sits at now, others an hour that ends by midnight, none under an hour; off, unscheduled and later ones left out (T159)", () => {
  const now = NOW.getTime();
  const min = 60_000;
  const at = (a: Automation, next: number | null): AutomationEntry => ({ automation: a, next });
  const blocks = weekBlocks(
    [
      at(auto({ id: "e", name: "Every", rule: { kind: "every", minutes: 360 } }), now + 30 * min),
      at(auto({ id: "d", name: "Daily" }), now + 60 * min),
      at(auto({ id: "o", name: "Off", enabled: false }), now + 60 * min),
      at(auto({ id: "n", name: "None" }), null),
      at(auto({ id: "l", name: "Later" }), new Date(2026, 11, 25, 0, 0).getTime()),
      at(auto({ id: "s", name: "Sixth" }), new Date(2026, 11, 24, 23, 45).getTime()),
      at(auto({ id: "w", name: "Waiting", rule: { kind: "every", minutes: 600 } }), now - 700 * min),
    ],
    now,
  );
  const of = (id: string) => blocks.filter((b) => b.automation.id === id).map((b) => [b.day, b.from, b.to]);
  expect(of("e")).toEqual([[0, "11:00", "23:00"], ...[1, 2, 3, 4, 5, 6].map((d) => [d, "05:00", "23:00"])]);
  expect(of("d")).toEqual([[0, "11:30", "12:30"]]);
  expect(of("s")).toEqual([[6, "23:45", "23:59"]]);
  expect(of("w")[0]).toEqual([0, "10:30", "18:50"]);
  expect([...of("o"), ...of("n"), ...of("l")]).toEqual([]);
  expect(blocks.map((b) => b.day)).toEqual([...blocks.map((b) => b.day)].sort((x, y) => x - y));
  expect(weekBlocks([at(auto({ rule: { kind: "every", minutes: 5 } }), now)], now)).toHaveLength(7);
  const late = new Date(2026, 11, 18, 23, 40).getTime();
  expect(weekBlocks([at(auto({ rule: { kind: "every", minutes: 30 } }), late)], late)[0]).toMatchObject({ from: "23:40", to: "23:59" });
  expect(weekBlocks([at(auto({ rule: { kind: "every", minutes: 1440 } }), now + 19 * min)], now)[0]).toMatchObject({ from: "10:49", to: "11:49" });
});

test("run times: today's by clock, earlier ones with month/day; runs latest first (T130)", () => {
  expect(clock(new Date(2026, 11, 18, 7, 5).getTime())).toBe("07:05");
  expect(runTime(new Date(2026, 11, 18, 9, 0).getTime(), NOW.getTime())).toBe("Today 09:00");
  expect(runTime(new Date(2026, 11, 17, 23, 59).getTime(), NOW.getTime())).toBe("12/17 23:59");
  const sessions = [run({ id: "a", created: 1 }), run({ id: "b", created: 3 }), run({ id: "c", created: 2, automation: "other" }), run({ id: "d", created: 2 })];
  expect(runsOf(sessions, "a1").map((s) => s.id)).toEqual(["b", "d", "a"]);
});

test("a daily rule's later runs come from its Core: those after now and within the week are blocks, none are made up (T159)", () => {
  const now = NOW.getTime();
  const hour = 3_600_000;
  const daily = (next: number, later?: number[]) => weekBlocks([{ automation: auto({ rule: { kind: "daily", at: "10:00" } }), next, later }], now).map((b) => [b.day, b.from]);
  expect(daily(now - hour / 2, [now + 23.5 * hour, now + 6 * 24 * hour - hour / 2, now + 7 * 24 * hour - hour / 2])).toEqual([[0, "10:30"], [1, "10:00"], [6, "10:00"]]);
  expect(daily(now - 30 * hour, [now - 6 * hour, now + 18 * hour])).toEqual([[0, "10:30"], [1, "04:30"]]);
  expect(daily(now + hour)).toEqual([[0, "11:30"]]);
  expect(weekBlocks([{ automation: auto({ rule: { kind: "once", at: "2026-12-18T10:45" } }), next: now + 15 * 60_000 }], now)).toHaveLength(1);
});

test("T208: while the machine's automations.list has failed with nothing listed, the sidebar takes a session an automation made as a run", () => {
  const core = (error: string | null) => ({ automations: () => [], automationsError: () => error, automationsHalted: () => null });
  const page = (error: string | null) =>
    createAutomations({ machines: () => [], coreFor: () => core(error) as never, draft: newDraft(() => [], () => true).current, listedAgents: () => null, agentsMissing: () => true, fetchAgents: async () => {}, openRun: () => {} });
  expect([page("timed out").isRun("m", run({})), page("timed out").isRun("m", run({ automation: undefined })), page(null).isRun("m", run({}))]).toEqual([true, false, false]);
});
