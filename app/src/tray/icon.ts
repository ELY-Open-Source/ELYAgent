import { cleanup, computed, effect } from "nsh";
import { Tray } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { Session } from "../protocol/Session";
import { needsYou, type MachineSessions } from "../tree/model";
import idle from "./idle.svg";
import running from "./running.svg";
import stuck from "./stuck.svg";

/** The tray icon for the sessions: stuck before running while one needs the user, as the sidebar's Needs attention counts it; idle until this connection has listed them. */
export const trayIcon = (listed: boolean, sessions: Session[]) =>
  !listed ? idle : sessions.some(needsYou) ? stuck : sessions.some((s) => s.status === "running") ? running : idle;

/** Keeps the tray icon, its tooltip and its Open and Quit menu in step with the online machines' sessions. */
export function showTray(machines: () => readonly MachineSessions[], localListed: () => boolean, show: () => void, set: typeof Tray.set = (options) => Tray.set(options)) {
  const icon = computed(() => {
    const allOnline = machines().filter((m) => m.machine.online);
    const listed = localListed() || allOnline.length > 0;
    return trayIcon(listed, allOnline.flatMap((m) => m.sessions));
  });
  effect(() => {
    set({
      icon: icon(),
      tooltip: t("app.name"),
      menu: [
        { label: t("tray.open"), onSelect: show },
        { label: t("tray.quit"), role: "quit" },
      ],
      onClick: show,
    });
  });
  cleanup(() => set(null));
}
