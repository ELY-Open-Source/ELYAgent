import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import type { Status } from "../protocol/Status";
import { folderLabel } from "../session/model";
import { row as rowSize, space } from "../ui/tokens";

export type MachineSessions = {
  machine: Machine;
  sessions: readonly Session[];
};

export type ThreadSelection = {
  machine: string;
  session: string;
  thread: string;
};

/** Every sidebar row is one text row high (A11). */
export const ROW = rowSize.text;
/** Room above a folder that follows another folder's rows, and above a later machine's name. */
const FOLDER_GAP = space(2);
const MACHINE_GAP = space(4);

type RowBase = {
  key: string;
  machine: Machine;
  /** Room above the row, then where the row's box starts in the list. */
  pad: number;
  y: number;
};

/** A row of the sidebar list: a machine's name (with more than one machine), a folder, a session in it, or a Worker of the selected session. */
export type SidebarRow =
  | (RowBase & { kind: "machine" })
  | (RowBase & { kind: "folder"; dir: string; label: string; open: boolean })
  | (RowBase & { kind: "session"; session: Session })
  | (RowBase & { kind: "worker"; session: Session; role: string });

/** A row's key starts with its kind; machine ids, session ids and role names hold no `:` (Core checks them), so no two rows share a key. */
export const folderKey = (machine: string, dir: string) => `folder:${machine}:${dir}`;

/** Case folding for the title search, a code point at a time with no locale: lower, upper, then lower, so `ς`, `σ` and `Σ` fold alike, and `ß`, `ẞ` and `ss`. */
const fold = (text: string) => Array.from(text, (c) => c.toLowerCase().toUpperCase().toLowerCase()).join("");

const byActivity = (a: Session, b: Session) => b.active - a.active || b.created - a.created || a.id.localeCompare(b.id);

/** A machine's sessions by folder: newest activity first, among folders and within each. */
function folders(sessions: readonly Session[]): { dir: string; sessions: Session[] }[] {
  const by = new Map<string, Session[]>();
  for (const session of [...sessions].sort(byActivity)) {
    const list = by.get(session.dir);
    if (list) list.push(session);
    else by.set(session.dir, [session]);
  }
  return [...by].map(([dir, list]) => ({ dir, sessions: list }));
}

/** The rows of the sidebar list, each at its place, and the key of the row the selection lights: the selected thread's row, or its folder's while that is collapsed. A query keeps the sessions whose title holds it in any case, with their folders and machines. */
export function sidebarRows(
  groups: readonly MachineSessions[],
  selected: ThreadSelection | null,
  collapsed: ReadonlySet<string>,
  query = "",
  rowHeight: number = ROW,
) {
  const q = fold(query);
  const rows: SidebarRow[] = [];
  let target: string | null = null;
  let y = 0;
  const push = (row: SidebarRow) => {
    rows.push(row);
    y = row.y + rowHeight;
  };
  const at = (pad: number) => ({ pad, y: y + pad });
  for (const { machine, sessions } of groups) {
    const kept = q ? sessions.filter((s) => fold(s.title).includes(q)) : sessions;
    if (q && !kept.length) continue;
    if (groups.length > 1) push({ kind: "machine", key: `machine:${machine.id}`, machine, ...at(rows.length ? MACHINE_GAP : 0) });
    const list = folders(kept);
    const dirs = sessions.map((s) => s.dir);
    for (const folder of list) {
      const key = folderKey(machine.id, folder.dir);
      const open = !collapsed.has(key);
      const after = rows.length > 0 && rows[rows.length - 1].kind !== "machine";
      push({ kind: "folder", key, machine, dir: folder.dir, label: folderLabel(folder.dir, dirs), open, ...at(after ? FOLDER_GAP : 0) });
      const holds = selected?.machine === machine.id && folder.sessions.some((s) => s.id === selected.session);
      if (!open) {
        if (holds) target = key;
        continue;
      }
      for (const session of folder.sessions) {
        const own = `${machine.id}:${session.id}`;
        push({ kind: "session", key: `session:${own}`, machine, session, ...at(0) });
        if (selected?.machine !== machine.id || selected.session !== session.id) continue;
        if (selected.thread === "main") target = `session:${own}`;
        for (const worker of session.workers ?? []) {
          const role = worker.role.name;
          push({ kind: "worker", key: `worker:${own}:${role}`, machine, session, role, ...at(0) });
          if (selected.thread === role) target = `worker:${own}:${role}`;
        }
      }
    }
  }
  return { rows, target };
}

/** Goal progress shown at the end of a session row while Goal is on and a checklist is registered. */
export function formatProgress(session: Session): string | null {
  if (!session.goal || !session.progress) return null;
  const { open, done, failed } = session.progress;
  const total = open + done + failed;
  return failed > 0 ? `${done}/${total} · ${failed} [!]` : `${done}/${total}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** How long ago `active` was at `now`, in the largest of 5 steps it reaches (A42): under a minute, minutes, hours, days, weeks. */
export function ago(active: number, now: number) {
  const gone = Math.max(0, now - active);
  if (gone < MINUTE) return { key: "time.ago.now", n: 0 } as const;
  if (gone < HOUR) return { key: "time.ago.minutes", n: Math.floor(gone / MINUTE) } as const;
  if (gone < DAY) return { key: "time.ago.hours", n: Math.floor(gone / HOUR) } as const;
  if (gone < WEEK) return { key: "time.ago.days", n: Math.floor(gone / DAY) } as const;
  return { key: "time.ago.weeks", n: Math.floor(gone / WEEK) } as const;
}

/** Maps a session status on an online machine to a StatusDot variant; offline machines always render offline. */
export function statusVariant(status: Status, online: boolean): "online" | "idle" | "busy" | "offline" {
  if (!online) return "offline";
  switch (status) {
    case "running":
      return "online";
    case "waiting":
      return "idle";
    case "stuck":
      return "busy";
    case "done":
      return "offline";
  }
}

export const STATUS_KEY = {
  running: "status.running",
  waiting: "status.waiting",
  stuck: "status.stuck",
  done: "status.done",
} as const satisfies Record<Status, string>;

export function isSelected(current: ThreadSelection | null, machine: string, session: string, thread: string): boolean {
  return current !== null && current.machine === machine && current.session === session && current.thread === thread;
}

/** Whether `selection` still exists in `groups`; returns false once a session or worker is removed. */
export function selectionExists(groups: readonly MachineSessions[], selection: ThreadSelection): boolean {
  const group = groups.find((g) => g.machine.id === selection.machine);
  const session = group?.sessions.find((s) => s.id === selection.session);
  if (!session) return false;
  if (selection.thread === "main") return true;
  return (session.workers ?? []).some((w) => w.role.name === selection.thread);
}

/** Keeps `current` if still present, falls back from a removed Worker thread to its live `main` thread, else null. */
export function fallbackSelection(groups: readonly MachineSessions[], current: ThreadSelection): ThreadSelection | null {
  if (selectionExists(groups, current)) return current;
  if (current.thread !== "main") {
    const main: ThreadSelection = { machine: current.machine, session: current.session, thread: "main" };
    if (selectionExists(groups, main)) return main;
  }
  return null;
}
