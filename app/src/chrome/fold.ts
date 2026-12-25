import { computed, effect, signal, untracked } from "nsh";
import { DOCK } from "../panel/model";
import { SIDEBAR, type PrefsStore } from "../settings/prefs";

/** Whether the desktop sidebar shows: as the user left it, but folded away by itself while the window cannot hold it at its narrowest beside the thread and the docked panel at theirs. It acts as that starts and ends only, so a sidebar the user brings back in a small window stays. */
export function createFold(prefs: Pick<PrefsStore, "sidebarShown" | "setSidebarShown">, docked: () => boolean) {
  /** The room the columns share; 0 until it is laid out. */
  const room = signal(0);
  const away = signal(false);
  const cramped = computed(() => room() > 0 && room() < SIDEBAR.min + DOCK.thread + (docked() ? DOCK.min : 0));
  effect(() => {
    const now = cramped();
    untracked(() => away.set(now));
  });
  const shown = () => prefs.sidebarShown() && !away();
  const set = (on: boolean) => {
    away.set(false);
    if (on !== prefs.sidebarShown()) void prefs.setSidebarShown(on);
  };
  return { room, docked, shown, toggle: () => set(!shown()), reveal: () => set(true) };
}

export type Fold = ReturnType<typeof createFold>;
