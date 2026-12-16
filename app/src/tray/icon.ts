import { cleanup, effect } from "nsh";
import { Tray } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import idle from "./idle.svg";
import running from "./running.svg";
import stuck from "./stuck.svg";

/** The tray icon for the sessions: stuck before running, since stuck needs the user; idle until this connection has listed them. */
export const trayIcon = (listed: boolean, sessions: Session[]) =>
  !listed ? idle : sessions.some((s) => s.status === "stuck") ? stuck : sessions.some((s) => s.status === "running") ? running : idle;

/** Keeps the tray icon, its tooltip and its Open and Quit menu in step with the online machines' sessions. */
export function showTray(machines: () => readonly MachineSessions[], localListed: () => boolean, show: () => void) {
  effect(() => {
    const allOnline = machines().filter((m) => m.machine.online);
    const listed = localListed() || allOnline.length > 0;
    Tray.set({
      icon: trayIcon(listed, allOnline.flatMap((m) => m.sessions)),
      tooltip: t("app.name"),
      menu: [
        { label: t("tray.open"), onSelect: show },
        { label: t("tray.quit"), role: "quit" },
      ],
      onClick: show,
    });
  });
  cleanup(() => Tray.set(null));
}
