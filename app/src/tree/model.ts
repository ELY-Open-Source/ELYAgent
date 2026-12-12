import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import type { Status } from "../protocol/Status";

export type MachineSessions = {
  machine: Machine;
  sessions: readonly Session[];
};

export type ThreadSelection = {
  machine: string;
  session: string;
  thread: string;
};

export type SessionEntry = {
  machine: Machine;
  session: Session;
};

/** One row of the tree: a session, or one of its Swarm Workers when `worker` is set; `key` names it across updates. */
export type TreeRow = SessionEntry & {
  key: string;
  worker: string | null;
};

/** Goal progress shown at the end of a session row while Goal is on and a checklist is registered. */
export function formatProgress(session: Session): string | null {
  if (!session.goal || !session.progress) return null;
  const { open, done, failed } = session.progress;
  const total = open + done + failed;
  return failed > 0 ? `${done}/${total} · ${failed} [!]` : `${done}/${total}`;
}

/** Flattens sessions across machines ordered by most recent activity first. */
export function sortSessions(groups: readonly MachineSessions[]): SessionEntry[] {
  const entries: SessionEntry[] = [];
  for (const group of groups) {
    for (const session of group.sessions) entries.push({ machine: group.machine, session });
  }
  return entries.sort(
    (a, b) =>
      b.session.active - a.session.active ||
      b.session.created - a.session.created ||
      a.session.id.localeCompare(b.session.id) ||
      a.machine.id.localeCompare(b.machine.id),
  );
}

/** Sessions by recent activity, each followed by its Worker rows. */
export function treeRows(groups: readonly MachineSessions[]): TreeRow[] {
  return sortSessions(groups).flatMap((entry) => {
    const key = `${entry.machine.id}:${entry.session.id}`;
    const workers = (entry.session.workers ?? []).map((w) => ({ ...entry, key: `${key}:${w.role.name}`, worker: w.role.name }));
    return [{ ...entry, key, worker: null }, ...workers];
  });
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
