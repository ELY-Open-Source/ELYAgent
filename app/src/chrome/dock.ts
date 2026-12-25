import type { PanelMode } from "../panel/model";
import type { PrefsStore } from "../settings/prefs";

/** Opens, shuts and turns the docked panel, each writing only what it changes: before the stored panel is read, what it says of the rest is not known. Shutting it, or leaving its Workers tab, leaves the open Worker's thread too. */
export function createDock(prefs: Pick<PrefsStore, "setDock">, worker: { open: () => boolean; leave: () => void }) {
  const set = (open?: boolean, mode?: PanelMode) => {
    if (worker.open() && (open === false || (mode !== undefined && mode !== "workers"))) worker.leave();
    void prefs.setDock({ ...(open === undefined ? null : { open }), ...(mode === undefined ? null : { mode }) });
  };
  return { set };
}
