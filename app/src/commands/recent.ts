import { cleanup, effect, signal, untracked } from "nsh";
import type { Session } from "../protocol/Session";
import type { MachineSessions, ThreadSelection } from "../tree/model";

export type Listed = { machine: string; session: Session };

/** How long after the last Ctrl+Tab the session it stopped at counts as used, when the key's release was not heard. */
const SETTLE_MS = 1_000;
const keyOf = (machine: string, session: string) => `${machine}\n${session}`;
const newest = (a: Listed, b: Listed) => b.session.active - a.session.active;

/** `settled` is told when stepping ends where it stands, not when the user opens another session. The sessions by last use in this run, then the others by activity; stepping through them keeps their order until it settles, as switching windows does. */
export function createRecent(deps: { machines: () => readonly MachineSessions[]; selected: () => ThreadSelection | null; isRun: (machine: string, session: Session) => boolean; open: (sel: ThreadSelection) => void; settled?: () => void }) {
  const used = signal<readonly string[]>([]);
  let walk: { keys: string[]; at: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** An offline machine's sessions cannot be opened. */
  const all = () => deps.machines().filter((m) => m.machine.online).flatMap((m) => m.sessions.map((session): Listed => ({ machine: m.machine.id, session })));
  const current = () => {
    const sel = deps.selected();
    return sel && keyOf(sel.machine, sel.session);
  };
  const touch = (key: string | null) => {
    if (key !== null && used()[0] !== key) used.set([key, ...used().filter((k) => k !== key)]);
  };
  const settle = () => {
    clearTimeout(timer);
    if (!walk) return;
    const there = walk.keys[walk.at];
    walk = null;
    untracked(() => {
      touch(current());
      if (current() === there) deps.settled?.();
    });
  };
  cleanup(() => clearTimeout(timer));
  effect(() => {
    const key = current();
    if (walk && walk.keys[walk.at] === key) return;
    untracked(() => (settle(), touch(key)));
  });

  /** Archived sessions and an automation's runs come only once used. */
  const list = (): Listed[] => {
    const by = new Map(all().map((s) => [keyOf(s.machine, s.session.id), s]));
    const mine = used().flatMap((k) => by.get(k) ?? []);
    for (const k of used()) by.delete(k);
    return [...mine, ...[...by.values()].filter((s) => !s.session.archived && !deps.isRun(s.machine, s.session)).sort(newest)];
  };
  /** The sessions whose title holds `query` in any case, by activity, archived ones last. */
  const find = (query: string): Listed[] => {
    const q = query.toLowerCase();
    return all()
      .filter((s) => s.session.title.toLowerCase().includes(q))
      .sort((a, b) => Number(Boolean(a.session.archived)) - Number(Boolean(b.session.archived)) || newest(a, b));
  };
  const others = () => list().filter((s) => keyOf(s.machine, s.session.id) !== current());
  const step = (by: 1 | -1) => {
    const now = list();
    const keys = walk?.keys ?? now.map((s) => keyOf(s.machine, s.session.id));
    const n = keys.length;
    let at = walk?.at ?? keys.indexOf(current() ?? "");
    for (let i = 0; i < n; i++) {
      at = at < 0 ? (by > 0 ? 0 : n - 1) : (at + by + n) % n;
      const to = now.find((s) => keyOf(s.machine, s.session.id) === keys[at]);
      if (!to || keys[at] === current()) continue;
      walk = { keys, at };
      clearTimeout(timer);
      timer = setTimeout(settle, SETTLE_MS);
      return deps.open({ machine: to.machine, session: to.session.id, thread: "main" });
    }
  };
  return { others, find, step, settle };
}
export type Recent = ReturnType<typeof createRecent>;
