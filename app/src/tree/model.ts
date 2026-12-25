import { computed, effect, untracked } from "nsh";
import type { Machine } from "../protocol/Machine";
import type { Session } from "../protocol/Session";
import type { Status } from "../protocol/Status";
import { folderLabels } from "../session/model";
import { icon, row as rowSize, space, type } from "../ui/tokens";

export type MachineSessions = {
  machine: Machine;
  sessions: readonly Session[];
};

/** Whether `name` is an IPv4 or IPv6 address; host names hold no colon. */
const isAddress = (name: string) => name.includes(":") || (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) && name.split(".").every((part) => Number(part) <= 255));

/** `machines` by the short names they are shown under (A105): a host name up to its first dot, an IP address whole, and the full name where two machines' short ones are the same. */
export function shortNamed(machines: readonly Machine[]): Machine[] {
  const short = machines.map((m) => (isAddress(m.name) ? m.name : m.name.split(".")[0] || m.name));
  return machines.map((m, i) => ({ ...m, name: short.filter((name) => name === short[i]).length > 1 ? m.name : short[i] }));
}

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

/** A row of the sidebar list: a section's head (Needs attention, Running, a time's, Archived), the line that stands for `n` more that need attention, a machine's name (with more than one machine), a folder, a session, or a Worker of the selected session. */
export type SidebarRow =
  | (RowBase & { kind: "section"; section: Section; open: boolean; folds: boolean })
  | (RowBase & { kind: "more"; n: number })
  | (RowBase & { kind: "machine" })
  | (RowBase & { kind: "folder"; dir: string; label: string; open: boolean })
  | (RowBase & { kind: "session"; session: Session; folder: string | null })
  | (RowBase & { kind: "worker"; session: Session; role: string; folder: string | null });

/** A row's key starts with its kind; machine ids, session ids and role names hold no `:` (Core checks them), so no two rows share a key. */
export const folderKey = (machine: string, dir: string) => `folder:${machine}:${dir}`;

/** Case folding for the title search, a code point at a time with no locale: lower, upper, then lower, so `ς`, `σ` and `Σ` fold alike, and `ß`, `ẞ` and `ss`. */
const fold = (text: string) => Array.from(text, (c) => c.toLowerCase().toUpperCase().toLowerCase()).join("");
/** Each session's folded title: a push replaces the session's object, so a kept object's title is as it was. */
const folds = new WeakMap<Session, string>();
const foldedTitle = (session: Session) => {
  let title = folds.get(session);
  if (title === undefined) folds.set(session, (title = fold(session.title)));
  return title;
};

const byActivity = (a: Session, b: Session) => b.active - a.active || b.created - a.created || a.id.localeCompare(b.id);
const pinnedFirst = (a: Session, b: Session) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || byActivity(a, b);

/** What a session row shows, by priority: an approval waits, input waits, a turn runs, it failed, a plan is ready, it is done. */
type RowState = "approval" | "input" | "running" | "failed" | "plan" | "done";

export function rowState(session: Session): RowState | null {
  if (session.permits?.length) return "approval";
  if (session.attention === "input") return "input";
  if (session.status === "running") return "running";
  if (session.attention === "failed" || session.status === "stuck") return "failed";
  if (session.attention === "plan") return "plan";
  if (session.attention === "done" || session.status === "done") return "done";
  return null;
}

/** What needs the user, named ahead of the session's status. */
export const STATE_KEY = { approval: "tree.state.approval", input: "tree.state.input", failed: "tree.state.failed", plan: "tree.state.plan" } as const;

/** The state a session's row names: what needs the user, else running, done or its status. */
export function stateKey(session: Session): (typeof STATE_KEY)[keyof typeof STATE_KEY] | (typeof STATUS_KEY)[Status] {
  const s = rowState(session);
  if (s !== null && s in STATE_KEY) return STATE_KEY[s as keyof typeof STATE_KEY];
  return s === "running" ? STATUS_KEY.running : s === "done" ? STATUS_KEY.done : STATUS_KEY[session.status];
}

/** The states the Needs attention section holds. */
const NEEDS: ReadonlySet<RowState | null> = new Set<RowState | null>(["approval", "input", "failed", "plan"]);
export const needsYou = (session: Session) => !session.archived && NEEDS.has(rowState(session));

/** Whether a new session can start: some machine is online. */
export const canCreate = (groups: readonly MachineSessions[]) => groups.some((m) => m.machine.online);

/** A reply the user has not read: a turn ended after the sequence read up to. */
export const unread = (session: Session) => (session.ended ?? 0) > (session.seen ?? 0);

/** The turn end to mark read, when the main area shows the main thread (`thread`), that thread is the one Core pushes, Core is online with this connection's sessions listed and the view holds an end above what was read; else null. */
export function readUpTo(at: { session: Session; thread: string; pushedMain: boolean; shown: boolean; online: boolean; last: number | null }): number | null {
  const ended = at.session.ended ?? 0;
  if (at.thread !== "main" || !at.pushedMain || !at.shown || !at.online || ended <= (at.session.seen ?? 0) || (at.last ?? 0) < ended) return null;
  return ended;
}

export const SECTION_KEY = { inbox: "section:inbox", running: "section:running", today: "section:today", yesterday: "section:yesterday", week: "section:week", older: "section:older", archived: "section:archived" } as const;
type Section = keyof typeof SECTION_KEY;
/** Collapsed while Needs attention shows only its first `NEEDS_SHOWN`. */
export const MORE_KEY = "section:more";
const NEEDS_SHOWN = 3;

/** How the sessions that neither need the user nor run nor are archived are grouped. */
export const TREE_VIEWS = ["folders", "time"] as const;
export type TreeView = (typeof TREE_VIEWS)[number];
const TIMES = ["today", "yesterday", "week", "older"] as const;
/** When today, yesterday and the 7 days before today start, by the local calendar, so a day the clocks change is one day too. */
export function dayStarts(now: number): readonly number[] {
  const d = new Date(now);
  return [0, 1, 7].map((back) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime());
}

type Place = "inbox" | "running" | "archived" | "folder";
/** Where a session's row belongs as it is now; none for a run of an automation that needs nothing. An offline machine's sessions are not known to run. */
function placeOf(machine: Machine, session: Session, run: boolean): Place | null {
  if (session.archived) return "archived";
  if (needsYou(session)) return "inbox";
  if (run) return null;
  return rowState(session) === "running" && machine.online ? "running" : "folder";
}

/** The open session and the place its row keeps. */
export type Held = { own: string; place: Place };

/** The open session stays where it was when it was opened, so the row being read does not jump as its turns start and end; it still moves up once it needs the user, with the archive, and out of Running once its machine is offline. */
export function hold(prev: Held | null, groups: readonly MachineSessions[], selected: ThreadSelection | null, run: (machine: string, session: Session) => boolean = () => false): Held | null {
  const group = groups.find((g) => g.machine.id === selected?.machine);
  const session = group?.sessions.find((s) => s.id === selected!.session);
  if (!group || !session) return null;
  const own = `${group.machine.id}:${session.id}`;
  const place = placeOf(group.machine, session, run(group.machine.id, session));
  if (place === null) return null;
  const stays = prev?.own === own && prev.place !== "archived" && place !== "archived" && place !== "inbox" && (prev.place !== "running" || group.machine.online);
  return stays ? prev : { own, place };
}

/** A machine's sessions by folder: newest activity first among folders, pinned then newest within each. */
function folders(sessions: readonly Session[]): { dir: string; sessions: Session[] }[] {
  const by = new Map<string, { dir: string; newest: Session; sessions: Session[] }>();
  for (const session of sessions) {
    const folder = by.get(session.dir);
    if (!folder) {
      by.set(session.dir, { dir: session.dir, newest: session, sessions: [session] });
      continue;
    }
    folder.sessions.push(session);
    if (byActivity(session, folder.newest) < 0) folder.newest = session;
  }
  const list = [...by.values()].sort((a, b) => byActivity(a.newest, b.newest));
  for (const folder of list) folder.sessions.sort(pinnedFirst);
  return list;
}

/** The narrowest a session row's title gets while marks beside it give way. */
export const TITLE_MIN = 48;

/** A small text's width by its characters: wide (CJK) ones a full em, others the mono advance. */
export const textWidth = (text: string) => [...text].reduce((w, c) => w + (/[\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(c) ? type.small.size : type.small.size * 0.6), 0);

/** Which marks a session row of `width` shows beside a title of at least TITLE_MIN: the PR number gives way first, then the pin; the trail is cut last. */
export function rowFit(width: number, marks: { pr: string | null; pinned: boolean; trail: string }): { pr: boolean; pinned: boolean } {
  if (width <= 0) return { pr: marks.pr !== null, pinned: marks.pinned };
  const need = (pr: boolean, pinned: boolean) =>
    space(4) + icon.box + TITLE_MIN + textWidth(marks.trail) + space(2) * (2 + Number(pr) + Number(pinned)) + (pr ? textWidth(marks.pr!) : 0) + (pinned ? icon.box : 0);
  const pinned = marks.pinned && need(false, true) <= width;
  return { pr: marks.pr !== null && need(true, pinned) <= width, pinned };
}

/** The rows the tree line runs beside: the sessions and Workers of the folder that holds the selected thread, each with whether it ends the folder. */
export function treeLine(rows: readonly SidebarRow[], target: string | null): ReadonlyMap<string, boolean> {
  const lit = rows.find((r) => r.key === target);
  const folder = lit && (lit.kind === "session" || lit.kind === "worker") ? lit.folder : null;
  const inside = folder === null ? [] : rows.filter((r) => (r.kind === "session" || r.kind === "worker") && r.folder === folder);
  return new Map(inside.map((r, i) => [r.key, i === inside.length - 1]));
}

/** The rows of the sidebar list, each at its place, how many need the user and where their section ends (`needs`), and the key of the row the selection lights: the selected thread's row, or its folder's or section's while that is collapsed. Sessions that need the user sit in Needs attention on top, its first few unless opened or the selected one lies further down, then those running, archived ones in Archived at the bottom (collapsed until opened), the rest in their folders, or with `days` (`dayStarts`) by when they were last active, all machines together. A query keeps the sessions whose title holds it in any case, with their folders and machines. */
export function sidebarRows(
  groups: readonly MachineSessions[],
  selected: ThreadSelection | null,
  collapsed: ReadonlySet<string>,
  query = "",
  rowHeight: number = ROW,
  run: (machine: string, session: Session) => boolean = () => false,
  held: Held | null = null,
  days: readonly number[] | null = null,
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
  const pushSession = (machine: Machine, session: Session, folder: string | null = null) => {
    const own = `${machine.id}:${session.id}`;
    push({ kind: "session", key: `session:${own}`, machine, session, folder, pad: 0, y });
    if (selected?.machine !== machine.id || selected.session !== session.id) return;
    if (selected.thread === "main") target = `session:${own}`;
    for (const worker of session.workers ?? []) {
      const role = worker.role.name;
      push({ kind: "worker", key: `worker:${own}:${role}`, machine, session, role, folder, ...at(0) });
      if (selected.thread === role) target = `worker:${own}:${role}`;
    }
  };
  const holds = (machine: Machine, list: readonly Session[]) => selected?.machine === machine.id && list.some((s) => s.id === selected.session);
  type Item = { machine: Machine; session: Session };
  const [inbox, running, archived]: Item[][] = [[], [], []];
  const kept = groups.map(({ machine, sessions }) => {
    const rest: Session[] = [];
    for (const session of sessions) {
      if (q && !foldedTitle(session).includes(q)) continue;
      const place = held?.own === `${machine.id}:${session.id}` ? held.place : placeOf(machine, session, run(machine.id, session));
      if (place === "folder") rest.push(session);
      else if (place !== null) ({ inbox, running, archived })[place].push({ machine, session });
    }
    return { machine, sessions, rest };
  });
  for (const list of [inbox, running, archived]) list.sort((a, b) => byActivity(a.session, b.session));

  let needs = { n: 0, end: 0 };
  if (inbox.length) {
    // The open session past the first few keeps them all listed: nothing to fold.
    const folds = inbox.length > NEEDS_SHOWN && !inbox.slice(NEEDS_SHOWN).some(({ machine, session }) => holds(machine, [session]));
    const open = !folds || !collapsed.has(MORE_KEY);
    push({ kind: "section", key: SECTION_KEY.inbox, section: "inbox", open, folds, machine: inbox[0].machine, ...at(0) });
    for (const { machine, session } of open ? inbox : inbox.slice(0, NEEDS_SHOWN)) pushSession(machine, session);
    if (!open) push({ kind: "more", key: MORE_KEY, n: inbox.length - NEEDS_SHOWN, machine: inbox[0].machine, ...at(0) });
    needs = { n: inbox.filter(({ session }) => needsYou(session)).length, end: y };
  }
  if (running.length) {
    push({ kind: "section", key: SECTION_KEY.running, section: "running", open: true, folds: false, machine: running[0].machine, ...at(rows.length ? FOLDER_GAP : 0) });
    for (const { machine, session } of running) pushSession(machine, session);
  }
  /** A section that folds its sessions away; folded, it stands for the selected one. */
  const pushFolding = (section: Section, items: readonly Item[], pad: number) => {
    if (!items.length) return;
    const key = SECTION_KEY[section];
    const open = !collapsed.has(key);
    push({ kind: "section", key, section, open, folds: true, machine: items[0].machine, ...at(rows.length ? pad : 0) });
    for (const { machine, session } of items) {
      if (open) pushSession(machine, session);
      else if (holds(machine, [session])) target = key;
    }
  };
  if (days) {
    const all = kept.flatMap(({ machine, rest }) => rest.map((session) => ({ machine, session }))).sort((a, b) => pinnedFirst(a.session, b.session));
    TIMES.forEach((time, i) => pushFolding(time, all.filter(({ session: { active } }) => active >= (days[i] ?? -Infinity) && (i === 0 || active < days[i - 1])), FOLDER_GAP));
  }
  for (const { machine, sessions, rest } of days ? [] : kept) {
    if (q && !rest.length) continue;
    if (groups.length > 1) push({ kind: "machine", key: `machine:${machine.id}`, machine, ...at(rows.length ? MACHINE_GAP : 0) });
    const label = folderLabels(sessions.map((s) => s.dir));
    for (const folder of folders(rest)) {
      const key = folderKey(machine.id, folder.dir);
      const open = !collapsed.has(key);
      const after = rows.length > 0 && rows[rows.length - 1].kind !== "machine";
      push({ kind: "folder", key, machine, dir: folder.dir, label: label(folder.dir), open, ...at(after ? FOLDER_GAP : 0) });
      if (!open) {
        if (holds(machine, folder.sessions)) target = key;
        continue;
      }
      for (const session of folder.sessions) pushSession(machine, session, key);
    }
  }
  pushFolding("archived", archived, MACHINE_GAP);
  return { rows, target, needs };
}

const sameMachine = (a: Machine, b: Machine) => a.id === b.id && a.name === b.name && a.online === b.online;
/** What a row shows besides what its key says and its machine. */
const SHOWN = ["pad", "session", "folder", "label", "open", "folds", "n"] as const;
type Shown = Partial<Record<(typeof SHOWN)[number], unknown>>;
const sameRow = (a: SidebarRow, b: SidebarRow) => (a.machine === b.machine || sameMachine(a.machine, b.machine)) && SHOWN.every((k) => (a as Shown)[k] === (b as Shown)[k]);

/** `next` with every row whose content did not change kept as `prev`'s object, so only changed rows render again; a kept row's `y` may be old. */
export function keepRows(prev: readonly SidebarRow[], next: readonly SidebarRow[]): SidebarRow[] {
  let by: Map<string, SidebarRow> | undefined;
  return next.map((r, i) => {
    const was = prev[i]?.key === r.key ? prev[i] : (by ??= new Map(prev.map((p) => [p.key, p]))).get(r.key);
    return was && sameRow(was, r) ? was : r;
  });
}

/** Whether a row being made is new to the list, so it fades in: one of the rows the latest change brought (`added`), made with that change and not scrolled into view later. */
export function entering(added: () => ReadonlySet<string>): (key: string) => boolean {
  let settled: ReadonlySet<string> | null = null;
  effect(() => {
    const now = added();
    queueMicrotask(() => (settled = now));
  });
  return (key) => {
    const now = untracked(added);
    return now !== settled && now.has(key);
  };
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

const STATUS_KEY = {
  running: "status.running",
  waiting: "status.waiting",
  stuck: "status.stuck",
  done: "status.done",
} as const satisfies Record<Status, string>;

export function isSelected(current: ThreadSelection | null, machine: string, session: string, thread: string): boolean {
  return current !== null && current.machine === machine && current.session === session && current.thread === thread;
}

/** The selected session as its Core last sent it, so a push for another session leaves its readers alone. */
export const openSession = (selected: () => ThreadSelection | null, sessions: (machine: string) => readonly Session[] | undefined) =>
  computed(() => {
    const current = selected();
    return (current && sessions(current.machine)?.find((s) => s.id === current.session)) ?? null;
  });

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
