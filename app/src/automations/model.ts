import { t } from "nsh/i18n";
import type { Automation } from "../protocol/Automation";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Permission } from "../protocol/Permission";
import type { Rule } from "../protocol/Rule";
import type { Session } from "../protocol/Session";
import { trimSpace } from "../settings/workflows";

export type RuleKind = Rule["kind"];

/** The editor's fields as typed; `fromForm` checks them. */
export type Form = {
  name: string;
  prompt: string;
  dir: string;
  agent: string | null;
  model: string | null;
  permission: Permission;
  goal: boolean;
  kind: RuleKind;
  date: string;
  time: string;
  minutes: string;
  days: readonly number[];
};

const MINUTES = { min: 5, max: 525_600 } as const;
/** The years Core's rules take (automations/rule.rs). */
const YEARS = { min: 1971, max: 9997 } as const;
const WEEKDAYS = [1, 2, 3, 4, 5];
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

const pad = (n: number) => String(n).padStart(2, "0");
/** Weekday names; day `d` (1 Monday to 7 Sunday) is at `d - 1`. */
export const DAY_KEY = ["automations.day.1", "automations.day.2", "automations.day.3", "automations.day.4", "automations.day.5", "automations.day.6", "automations.day.7"] as const;
const dayList = (days: readonly number[]) => days.map((d) => t(DAY_KEY[d - 1])).join(t("automations.days.separator"));

/** The rule as the list shows it (PRD: 工作日 09:00). */
export function ruleText(rule: Rule): string {
  switch (rule.kind) {
    case "once": {
      const [date, time] = rule.at.split("T");
      return t("automations.rule.once", { date, time });
    }
    case "every":
      return t("automations.rule.every", { n: rule.minutes });
    case "daily": {
      const days = rule.days ?? [];
      if (days.length === 0 || days.length === 7) return t("automations.rule.daily", { time: rule.at });
      if (days.length === 5 && days.every((d, i) => d === WEEKDAYS[i])) return t("automations.rule.weekdays", { time: rule.at });
      return t("automations.rule.days", { days: dayList(days), time: rule.at });
    }
  }
}

/** The least a block spans: WeekView draws a block at least a control tall (to 55 minutes on a phone) but sizes its hours from block ends only. */
const BLOCK = 60 * 60_000;

/** The local midnight `days` after the one of `ms`. */
const midnight = (ms: number, days = 0) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
};

/** One block of the week view: its day from today (0 to 6), from and to (`HH:MM`), and the automation it belongs to. */
export type WeekBlock = { day: number; from: string; to: string; automation: Automation };

/** The blocks from now to the end of the sixth day after today: an every-N rule repeats after its next run and shows as one block a day from its first run there to its last, other runs (a daily one's from the later runs its machine's Core listed) each an hour block that ends by midnight; no block is under an hour; a due run sits at `now`. */
export function weekBlocks(entries: readonly AutomationEntry[], now: number): WeekBlock[] {
  const end = midnight(now, 7);
  const out: (WeekBlock & { at: number })[] = [];
  const dayOf = (at: number) => Math.round((midnight(at) - midnight(now)) / 86_400_000);
  const block = (a: Automation, at: number, until: number) => out.push({ at, day: dayOf(at), from: clock(at), to: clock(Math.min(until, midnight(at, 1) - 60_000)), automation: a });
  for (const { automation: a, next, later } of entries) {
    if (!a.enabled || next === null || next >= end) continue;
    const first = Math.max(next, now);
    if (a.rule.kind === "every") {
      const step = a.rule.minutes * 60_000;
      const after = next + Math.max(1, Math.floor((now - next) / step) + 1) * step;
      for (let day = dayOf(first); day < 7; day++) {
        const [from, to] = [midnight(now, day), midnight(now, day + 1)];
        const run = first >= from ? first : after + Math.max(0, Math.ceil((from - after) / step)) * step;
        if (run < to) block(a, run, Math.max(after + (Math.ceil((to - after) / step) - 1) * step, run + BLOCK));
      }
      continue;
    }
    for (const at of [first, ...(later ?? []).filter((at) => at > now && at < end)]) block(a, at, at + BLOCK);
  }
  return out.sort((x, y) => x.at - y.at).map(({ at: _, ...b }) => b);
}

/** A moment as this device's local `HH:MM`. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** When a run started, as its row shows it: today's by time, others by month/day and time. */
export function runTime(at: number, now: number): string {
  const d = new Date(at);
  if (d.toDateString() === new Date(now).toDateString()) return t("automations.runs.today", { time: clock(at) });
  return t("automations.runs.at", { date: `${d.getMonth() + 1}/${d.getDate()}`, time: clock(at) });
}

/** An automation's runs, latest first. */
export const runsOf = (sessions: readonly Session[], id: string) => sessions.filter((s) => s.automation === id).sort((a, b) => b.created - a.created || a.id.localeCompare(b.id));

/** The editor's fields for `a`, or for a new automation from `fresh`. */
export function toForm(a: Automation | null, fresh: Pick<Form, "dir" | "agent" | "model" | "permission">, now: Date): Form {
  const later = new Date(now.getTime() + 60 * 60_000);
  const base: Form = {
    name: "",
    prompt: "",
    ...fresh,
    goal: false,
    kind: "daily",
    date: `${later.getFullYear()}-${pad(later.getMonth() + 1)}-${pad(later.getDate())}`,
    time: `${pad(later.getHours())}:00`,
    minutes: "60",
    days: [],
  };
  if (!a) return base;
  const form: Form = { ...base, name: a.name, prompt: a.prompt, dir: a.dir, agent: a.agent, model: a.model ?? null, permission: a.permission ?? "auto", goal: a.goal, kind: a.rule.kind };
  if (a.rule.kind === "once") {
    const [date, time] = a.rule.at.split("T");
    return { ...form, date, time };
  }
  if (a.rule.kind === "every") return { ...form, minutes: String(a.rule.minutes) };
  return { ...form, time: a.rule.at, days: a.rule.days ?? [] };
}

/** The automation to save from `form` over `base` (its id, switch, creator, and level while agent and model stay), or the key of the first field that is wrong; a one-time run already past is Core's to refuse, in its machine's time zone. */
export function fromForm(form: Form, base: Automation): { automation: Automation } | { invalid: string } {
  const name = trimSpace(form.name);
  if (!name) return { invalid: "automations.invalid.name" };
  if (!trimSpace(form.prompt)) return { invalid: "automations.invalid.prompt" };
  if (!form.dir) return { invalid: "automations.invalid.folder" };
  if (!form.agent) return { invalid: "automations.invalid.agent" };
  let rule: Rule;
  if (form.kind === "every") {
    const n = /^\d+$/.test(form.minutes.trim()) ? Number(form.minutes.trim()) : NaN;
    if (!(n >= MINUTES.min && n <= MINUTES.max)) return { invalid: "automations.invalid.minutes" };
    rule = { kind: "every", minutes: n };
  } else {
    const time = form.time.trim();
    const hm = TIME.exec(time);
    if (form.kind === "once") {
      const date = form.date.trim();
      const ymd = DATE.exec(date);
      const [y, m, d] = ymd ? [Number(ymd[1]), Number(ymd[2]), Number(ymd[3])] : [0, 0, 0];
      const day = new Date(Date.UTC(y, m - 1, d));
      if (y < YEARS.min || y > YEARS.max || day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d) return { invalid: "automations.invalid.date" };
      if (!hm) return { invalid: "automations.invalid.time" };
      rule = { kind: "once", at: `${date}T${time}` };
    } else {
      if (!hm) return { invalid: "automations.invalid.time" };
      const days = [...new Set(form.days)].sort((a, b) => a - b);
      rule = days.length ? { kind: "daily", at: time, days } : { kind: "daily", at: time };
    }
  }
  const same = form.agent === base.agent && form.model === (base.model ?? null);
  return {
    automation: {
      id: base.id,
      name,
      prompt: form.prompt,
      dir: form.dir,
      agent: form.agent,
      ...(form.model ? { model: form.model } : null),
      ...(same && base.level ? { level: base.level } : null),
      permission: form.permission,
      goal: form.goal,
      rule,
      enabled: base.enabled,
      creator: base.creator,
    },
  };
}

/** Whether `s` is a run of an automation that still exists; with no list because reading it `failed`, every session an automation made counts. */
export const isRun = (s: Session, entries: readonly AutomationEntry[], failed = false) => s.automation !== undefined && ((failed && entries.length === 0) || entries.some((e) => e.automation.id === s.automation));

/** The running run, other than `except`, that holds `dir` (A84), with its automation, named by the session while the list `failed`. */
export function busyRun(sessions: readonly Session[], entries: readonly AutomationEntry[], dir: string, except: string | null, failed = false) {
  for (const s of sessions) {
    if (s.id === except || s.dir !== dir || s.status !== "running" || !isRun(s, entries, failed)) continue;
    return { session: s, automation: { name: entries.find((e) => e.automation.id === s.automation)?.automation.name ?? s.title } };
  }
  return null;
}
