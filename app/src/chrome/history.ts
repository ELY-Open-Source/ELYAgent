import { effect, signal, untracked } from "nsh";
import type { SettingsTab } from "../settings/SettingsNav";

/** Somewhere the main area can be: a session, the automations page or a page of Settings, with the machine it shows. */
export type Place = { at: "session"; machine: string; session: string } | { at: "automations" } | { at: "settings"; tab: SettingsTab; machine?: string | null };

const LIMIT = 100;
const same = (a: Place | null, b: Place | null | undefined) => JSON.stringify(a) === JSON.stringify(b);
/** One page of Settings, whatever its machine: turning it to another is no new place. */
const samePage = (a: Place, b: Place | undefined) => a.at === "settings" && b?.at === "settings" && a.tab === b.tab;

/** The places seen, stepped through as a browser's pages are: going somewhere new drops what lay ahead. A new session's draft is no place, so Back from it goes to the last one; places that cannot be shown now are passed over. */
export function createHistory(deps: { here: () => Place | null; can: (place: Place) => boolean; go: (place: Place) => void }) {
  const trail = signal<{ places: readonly Place[]; now: number }>({ places: [], now: -1 });
  effect(() => {
    const here = deps.here();
    untracked(() => {
      const { places, now } = trail();
      if (here === null || same(here, places[now])) return;
      if (samePage(here, places[now])) return trail.set({ places: places.with(now, here), now });
      const next = [...places.slice(0, now + 1), here].slice(-LIMIT);
      trail.set({ places: next, now: next.length - 1 });
    });
  });
  const find = (by: 1 | -1): number => {
    const { places, now } = trail();
    const here = deps.here();
    // On a draft the place left for it is one step back.
    for (let i = here === null && by < 0 ? now : now + by; i >= 0 && i < places.length; i += by) if (!same(places[i], here) && deps.can(places[i])) return i;
    return -1;
  };
  const step = (by: 1 | -1) => {
    const i = find(by);
    if (i < 0) return;
    const { places } = trail();
    trail.set({ places, now: i });
    deps.go(places[i]);
  };
  return { can: (by: 1 | -1) => find(by) >= 0, step };
}
export type History = ReturnType<typeof createHistory>;
