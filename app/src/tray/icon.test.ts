import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import idle from "./idle.svg";
import running from "./running.svg";
import stuck from "./stuck.svg";
import { showTray, trayIcon } from "./icon";

const session = (status: Session["status"]): Session => ({ id: status, dir: "/w", agent: "stub", title: status, status, goal: false, created: 0, active: 0, rev: 1 });

test("the tray icon is stuck before running before idle", () => {
  expect(trayIcon(true, [])).toBe(idle);
  expect(trayIcon(true, [session("waiting"), session("done")])).toBe(idle);
  expect(trayIcon(true, [session("waiting"), session("running")])).toBe(running);
  expect(trayIcon(true, [session("running"), session("stuck")])).toBe(stuck);
});

test("until the connection has listed sessions the last list does not set the icon", () => {
  expect(trayIcon(false, [session("running"), session("stuck")])).toBe(idle);
});

test("T207: an archived stuck session leaves the tray as the sidebar does; one that waits for the user counts as stuck", () => {
  expect(trayIcon(true, [{ ...session("stuck"), archived: true }])).toBe(idle);
  expect(trayIcon(true, [{ ...session("stuck"), archived: true }, session("running")])).toBe(running);
  expect(trayIcon(true, [{ ...session("running"), permits: ["p"] }])).toBe(stuck);
});

test("T207: a session push that leaves the icon as it is does not set the tray again", () => {
  const list = signal([session("running")]);
  const set: unknown[] = [];
  showTray(() => [{ machine: { id: "m", name: "m", online: true }, sessions: list() }], () => true, () => {}, (options) => void set.push(options));
  for (const title of ["a", "b", "c"]) list.set([{ ...session("running"), title }]);
  expect(set.length).toBe(1);
  list.set([session("stuck")]);
  expect(set.length).toBe(2);
});
