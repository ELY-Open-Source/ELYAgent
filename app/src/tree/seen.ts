import { effect } from "nsh";
import type { Session } from "../protocol/Session";
import { readUpTo, type ThreadSelection } from "./model";

export type SeenDeps = {
  desktop: boolean;
  /** The main thread in the main area, its session as Core last sent it, and the last event its view holds. */
  main: () => ThreadSelection | null;
  session: () => Session | null;
  last: () => number | null;
  /** The selected thread; a phone shows it over the main thread. */
  thread: () => string;
  /** The thread Core pushes now. */
  pushed: () => ThreadSelection | null;
  settingsOpen: () => boolean;
  windowVisible: () => boolean;
  appActive: () => boolean;
  detailOpen: () => boolean;
  /** Core is connected and has listed its sessions on this connection. */
  ready: (machine: string) => boolean;
  update: (at: ThreadSelection, change: { seen: number }) => Promise<unknown>;
};

/** Marks the main thread's last turn end read while it is on screen; Core's pushed `seen` ends it, a reconnect or a return to the screen retries it. */
export function markSeen(deps: SeenDeps): void {
  const marking = new Set<string>();
  effect(() => {
    const sel = deps.main();
    const cur = deps.session();
    if (!sel || !cur || cur.id !== sel.session) return;
    const pushed = deps.pushed();
    const ended = readUpTo({
      session: cur,
      thread: deps.desktop ? "main" : deps.thread(),
      pushedMain: pushed?.machine === sel.machine && pushed.session === sel.session && pushed.thread === "main",
      shown: !deps.settingsOpen() && (deps.desktop ? deps.windowVisible() : deps.appActive() && deps.detailOpen()),
      online: deps.ready(sel.machine),
      last: deps.last(),
    });
    if (ended === null) return;
    const mark = `${sel.machine}:${cur.id}:${ended}`;
    if (marking.has(mark)) return;
    marking.add(mark);
    deps
      .update(sel, { seen: ended })
      .catch((e: unknown) => console.error(`app: marking ${mark} read failed: ${e}`))
      .finally(() => marking.delete(mark));
  });
}
