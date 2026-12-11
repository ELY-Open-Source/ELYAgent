import type { Session } from "../protocol/Session";
import idle from "./idle.svg";
import running from "./running.svg";
import stuck from "./stuck.svg";

/** The tray icon for the sessions: stuck before running, since stuck needs the user; idle until this connection has listed them. */
export const trayIcon = (listed: boolean, sessions: Session[]) =>
  !listed ? idle : sessions.some((s) => s.status === "stuck") ? stuck : sessions.some((s) => s.status === "running") ? running : idle;
