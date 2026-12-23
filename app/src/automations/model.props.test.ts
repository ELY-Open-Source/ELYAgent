import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { Automation } from "../protocol/Automation";
import type { Rule } from "../protocol/Rule";
import { fromForm, toForm, type Form } from "./model";

const NOW = new Date(2026, 11, 18, 10, 30);
const pad = (n: number) => String(n).padStart(2, "0");

/** Rust's `str::trim`: the Unicode White_Space characters, listed. */
const WS = "\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000";
function rustTrim(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && WS.includes(s[a])) a++;
  while (b > a && WS.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

/** Core's `check` in automations/mod.rs (rule.rs takes years 1971 to 9997); a one-time run already past is checked apart from it. */
function coreAccepts(a: Automation): boolean {
  const name = a.name;
  // eslint-disable-next-line no-control-regex
  const control = /[\u0000-\u001f\u007f-\u009f]/;
  if (!rustTrim(name) || rustTrim(name) !== name || control.test(name) || [...name].length > 100) return false;
  if (!rustTrim(a.prompt) || new TextEncoder().encode(a.prompt).length > 64 * 1024) return false;
  if (!a.dir.startsWith("/")) return false;
  for (const v of [a.agent, a.model, a.level]) if (v !== undefined && (!rustTrim(v) || control.test(v))) return false;
  const time = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  const r = a.rule;
  if (r.kind === "every") return r.minutes >= 5 && r.minutes <= 525_600;
  if (r.kind === "daily") return time(r.at) && (r.days ?? []).every((d, i, all) => d >= 1 && d <= 7 && (i === 0 || all[i - 1] < d));
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})$/.exec(r.at);
  if (!m || !time(m[4])) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return y >= 1971 && y <= 9997 && mo >= 1 && mo <= 12 && d >= 1 && d <= days[mo - 1];
}

const word = (rng: Rng) => rng.pick(["", " ", "a", " lead", "trail ", "名称", "x\ty", "z".repeat(101), "deploy notes", "\ufeffabc", "\u0085", "\u3000名\u3000", "a\u00a0"]);

function rule(rng: Rng): Rule {
  const kind = rng.pick(["once", "every", "daily"] as const);
  if (kind === "every") return { kind, minutes: rng.pick([4, 5, 60, 525_600, 525_601, rng.int(1, 600_000)]) };
  const at = `${pad(rng.int(0, 24))}:${pad(rng.pick([0, 30, 59, 60]))}`;
  if (kind === "daily") {
    const days = [...new Set(Array.from({ length: rng.int(0, 7) }, () => rng.int(1, 7)))].sort((a, b) => a - b);
    return days.length ? { kind, at, days } : { kind, at };
  }
  return { kind, at: `${rng.pick([1970, 1971, 2026, 2028, 9997, 9998])}-${pad(rng.int(1, 13))}-${pad(rng.int(1, 31))}T${at}` };
}

function automation(rng: Rng): Automation {
  const level = rng.bool() ? { level: rng.pick(["high", "low"]) } : null;
  const model = rng.bool() ? { model: rng.pick(["opus", "sonnet"]) } : null;
  return {
    id: rng.pick(["", "a1"]),
    name: word(rng),
    prompt: rng.pick(["", "  ", "run it", "多行\n提示", "\ufeff", "\u0085"]),
    dir: rng.pick(["/repo", "/w/x"]),
    agent: rng.pick(["claude", "codex"]),
    ...model,
    ...(model ? level : null),
    permission: rng.pick(["auto", "ask", "plan", "full"] as const),
    goal: rng.bool(),
    rule: rule(rng),
    enabled: rng.bool(),
    creator: rng.bool() ? { kind: "person" } : { kind: "session", id: "s1" },
  };
}

/** Half the forms get every field but the rule right, so the rule's checks are reached. */
function form(rng: Rng): Form {
  const right = rng.bool() ? { name: "a", prompt: "go", dir: "/repo", agent: "claude" } : null;
  return {
    name: word(rng),
    prompt: rng.pick(["", " \n", "go", "x".repeat(70_000), "\ufeff", "\u2028\u3000"]),
    dir: rng.pick(["", "/repo"]),
    agent: rng.pick([null, "claude"]),
    model: rng.pick([null, "opus"]),
    permission: rng.pick(["auto", "ask", "plan", "full"] as const),
    goal: rng.bool(),
    kind: rng.pick(["once", "every", "daily"] as const),
    date: rng.pick(["2026-12-18", "2020-01-01", "2027-02-29", "2028-02-29", "2027-13-01", "2027-1-1", " 2027-03-04 ", "1970-12-31", "1971-01-01", "9997-12-31", "9998-01-01", "2100-02-29"]),
    time: rng.pick(["10:30", "10:31", "23:59", "24:00", "9:00", " 08:15", "08:60"]),
    minutes: rng.pick(["5", "4", "60", " 90 ", "525600", "525601", "1e3", "-5", "", "007"]),
    days: Array.from({ length: rng.int(0, 9) }, () => rng.int(1, 7)),
    ...right,
  };
}

test("I83 automation form property: what Core accepts the form saves unchanged, and the form never refuses what Core would take (T129)", async () => {
  await forAll(600, (rng, log) => {
    const a = automation(rng);
    log.push(JSON.stringify(a).slice(0, 200));
    if (coreAccepts(a)) {
      const shown = toForm(a, { dir: "", agent: null, model: null, permission: "auto" }, NOW);
      expect(fromForm(shown, a)).toEqual({ automation: a });
      const moved = rng.bool() ? { ...shown, agent: a.agent === "claude" ? "codex" : "claude" } : { ...shown, model: a.model === "opus" ? "sonnet" : "opus" };
      const other = fromForm(moved, a);
      expect("automation" in other && other.automation.level).toBe(undefined);
    }
    const f = form(rng);
    log.push(JSON.stringify({ ...f, prompt: f.prompt.slice(0, 10) }));
    const base: Automation = { ...a, model: undefined, level: undefined };
    const made = fromForm(f, base);
    const days = [...new Set(f.days)].sort((x, y) => x - y);
    const kind = f.kind;
    const wanted: Automation = {
      ...base,
      name: rustTrim(f.name),
      prompt: f.prompt,
      dir: f.dir,
      agent: f.agent ?? "",
      ...(f.model ? { model: f.model } : null),
      permission: f.permission,
      goal: f.goal,
      rule:
        kind === "every"
          ? { kind, minutes: /^\d+$/.test(f.minutes.trim()) ? Number(f.minutes.trim()) : NaN }
          : kind === "daily"
            ? days.length ? { kind, at: f.time.trim(), days } : { kind, at: f.time.trim() }
            : { kind, at: `${f.date.trim()}T${f.time.trim()}` },
    };
    if (!f.model) delete wanted.model;
    delete wanted.level;
    if (coreAccepts(wanted)) expect(made).toEqual({ automation: wanted });
    else if ("automation" in made) {
      const n = made.automation.name;
      expect(/[\u0000-\u001f\u007f-\u009f]/.test(n) || [...n].length > 100 || new TextEncoder().encode(made.automation.prompt).length > 64 * 1024).toBe(true);
    }
  });
});
