import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import idle from "./idle.svg";
import running from "./running.svg";
import stuck from "./stuck.svg";
import { trayIcon } from "./icon";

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
