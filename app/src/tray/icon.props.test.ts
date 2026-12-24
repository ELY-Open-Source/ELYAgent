import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import { SECTION_KEY, sidebarRows } from "../tree/model";
import idle from "./idle.svg";
import running from "./running.svg";
import stuck from "./stuck.svg";
import { showTray } from "./icon";

const SESSIONS = (["running", "waiting", "stuck", "done"] as const).flatMap((status) =>
  ([undefined, null, "input", "failed", "plan", "done"] as const).flatMap((attention) =>
    [undefined, [], ["p"]].flatMap((permits) =>
      [undefined, false, true].map((archived) => ({ id: "s", dir: "/d", agent: "a", title: "t", goal: false, rev: 1, created: 0, active: 0, status, attention, permits, archived }) as unknown as Session),
    ),
  ),
);

test("I64 (B674): the tray is stuck when the sidebar of the online machines has a Needs attention section, which an archived session does not make; else it is running when a session runs, else idle", () => {
  const machine = (id: string, online: boolean) => ({ id, name: id, online });
  const groups = signal<{ machine: ReturnType<typeof machine>; sessions: Session[] }[]>([]);
  const local = signal(true);
  expect(new Set([idle, running, stuck]).size).toBe(3);
  let icon: unknown = null;
  showTray(groups, local, () => {}, (options) => void (icon = (options as { icon: unknown }).icon));
  const met = new Map<unknown, number>();
  let cases = 0;
  const check = (sessions: Session[][], online: boolean[], listed: boolean) => {
    cases++;
    const all = sessions.map((list, i) => ({ machine: machine(`m${i}`, online[i]), sessions: list }));
    groups.set(all);
    local.set(listed);
    const shown = all.filter((m) => m.machine.online);
    const needs = sidebarRows(shown, null, new Set()).rows.some((r) => r.kind === "section" && r.key === SECTION_KEY.inbox);
    const want = !listed && !shown.length ? idle : needs ? stuck : shown.some((m) => m.sessions.some((s) => s.status === "running")) ? running : idle;
    const at = JSON.stringify([all, listed]);
    expect([at, icon]).toEqual([at, want]);
    met.set(icon, (met.get(icon) ?? 0) + 1);
  };
  for (const s of SESSIONS) for (const online of [true, false]) for (const listed of [true, false]) check([[s]], [online], listed);
  const kinds = new Map(SESSIONS.map((s) => [JSON.stringify([s.status, s.attention ?? null, Boolean(s.permits?.length), Boolean(s.archived)]), s]));
  for (const a of kinds.values()) for (const b of kinds.values()) check([[a], [b]], [true, true], true);
  expect([SESSIONS.length, kinds.size]).toEqual([4 * 6 * 3 * 3, 4 * 5 * 2 * 2]);
  expect(cases).toBe(216 * 4 + 80 * 80);
  expect([idle, running, stuck].map((i) => (met.get(i) ?? 0) > 0)).toEqual([true, true, true]);
});
