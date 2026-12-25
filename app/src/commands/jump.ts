import { effect, lifecycle, platform, signal, type KeyEvent } from "nsh";
import type { SidebarRow, ThreadSelection } from "../tree/model";

/** How many sessions Ctrl/Cmd and a digit reach. */
export const JUMPS = 9;

/** The sidebar's first sessions from the top, as its rows stand, an offline machine's left out as their rows cannot be pressed: Ctrl/Cmd+n opens the n-th, and while the key is held each shows its number. */
export function jumps(rows: readonly SidebarRow[]): ThreadSelection[] {
  const first: ThreadSelection[] = [];
  for (const r of rows) {
    if (r.kind === "session" && r.machine.online) first.push({ machine: r.machine.id, session: r.session.id, thread: "main" });
    if (first.length === JUMPS) break;
  }
  return first;
}

/** Whether Ctrl (Cmd on Apple platforms) alone is down (`held`), and whether Control is, whatever else is (`control`; `hold` says a shortcut with it just ran, as its press goes unheard over a text field), from the key events of the app's root view; leaving the app lets it go, as the release then goes elsewhere. */
export function modHeld(focused: () => boolean) {
  const held = signal(false);
  const control = signal(false);
  const read = (e: KeyEvent, down: boolean) => {
    const apple = platform.os === "macos" || platform.os === "ios";
    // The event of a modifier itself may tell it as before or after.
    const on = (key: string, modifier: boolean) => (e.key === key ? down : modifier);
    const [ctrl, meta] = [on("Control", e.modifiers.control), on("Meta", e.modifiers.platform)];
    control.set(ctrl);
    held.set((apple ? meta && !ctrl : ctrl && !meta) && !on("Alt", e.modifiers.alt) && !on("Shift", e.modifiers.shift));
  };
  effect(() => {
    if (lifecycle() === "active" && focused()) return;
    held.set(false);
    control.set(false);
  });
  return { held, control, hold: () => control.set(true), onKeyDown: (e: KeyEvent) => read(e, true), onKeyUp: (e: KeyEvent) => read(e, false) };
}
