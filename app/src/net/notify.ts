import { cleanup, effect, Notifications, signal, Storage, untracked, type NotificationPermission, type ShowNotificationOptions, type StorageModule } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import type { Session } from "../protocol/Session";
import type { MachineSessions, ThreadSelection } from "../tree/model";

export type NotifyKind = "approval" | "input" | "failed" | "plan" | "done";

const KEY = "settings.notify";
const MUTED = "settings.notify.muted";
const BODY = { approval: "notify.approval", input: "notify.input", failed: "notify.failed", plan: "notify.plan", done: "notify.done" } as const;
const PREFIX = "session:";

type Mark = Pick<Session, "permits" | "ended">;

/** What changed between two sightings of a session that calls for a notification: a new approval request, or a turn end that left attention. */
export function notifyKind(prev: Mark | undefined, next: Session): NotifyKind | null {
  if (!prev) return null;
  const before = new Set(prev.permits ?? []);
  if ((next.permits ?? []).some((id) => !before.has(id))) return "approval";
  if ((next.ended ?? 0) <= (prev.ended ?? 0)) return null;
  return next.attention ?? null;
}

/** An automation in the muted list: its machine and id. */
export const muteKey = (machine: string, automation: string): string => JSON.stringify([machine, automation]);

export const notifyId = (sel: { machine: string; session: string }): string => `${PREFIX}${JSON.stringify([sel.machine, sel.session])}`;

/** The session a pressed notification names, or null for an id this app did not make. */
export function pressTarget(id: string): ThreadSelection | null {
  if (!id.startsWith(PREFIX)) return null;
  const parsed: unknown = JSON.parse(id.slice(PREFIX.length));
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return null;
  return { machine: parsed[0], session: parsed[1], thread: "main" };
}

export type NotifyApi = {
  permission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
  show(options: ShowNotificationOptions): Promise<boolean>;
  on(event: "press", listener: (press: { id: string }) => void): () => void;
};

/** The desktop-notification switch (stored, on by default) and the system's permission; turning it on asks the system at once, and each notification waits for that answer. */
export function createNotify(api: NotifyApi = Notifications, store: Pick<StorageModule, "getItem" | "setItem"> = Storage) {
  const wanted = signal(true);
  const permission = signal<NotificationPermission | null>(null);
  const error = signal<string | null>(null);
  const settled = signal(false);

  const fail = (what: string, e: unknown) => {
    console.error(`notify: ${what} failed: ${e}`);
    error.set(failureText(e));
  };

  const ask = async (request: boolean): Promise<NotificationPermission | null> => {
    try {
      const now = await api.permission();
      const answer = request && now === "default" && wanted() ? await api.requestPermission() : now;
      permission.set(answer);
      return answer;
    } catch (e) {
      fail("reading the notification permission", e);
      return null;
    }
  };

  let stored = true;
  let saving: Promise<void> = Promise.resolve();
  let latest = 0;
  let grant: Promise<NotificationPermission | null> = (async () => {
    try {
      const saved = await store.getItem(KEY);
      if (saved !== null) wanted.set(saved === "on");
    } catch (e) {
      fail("reading the notification setting", e);
    }
    stored = wanted();
    const answer = await ask(wanted());
    settled.set(true);
    return answer;
  })();

  /** The automations whose runs send no notification, as `muteKey`s; storage holds the same list. */
  const muted = signal<ReadonlySet<string>>(new Set());
  let storedMuted: ReadonlySet<string> | null = null;
  const readMuted = async () => {
    const saved = await store.getItem(MUTED);
    const list: unknown = saved === null ? [] : JSON.parse(saved);
    if (!Array.isArray(list) || list.some((k) => typeof k !== "string")) throw new Error(`${MUTED} is not a list of strings`);
    storedMuted = new Set(list as string[]);
    muted.set(storedMuted);
  };
  let muting: Promise<unknown> = readMuted().catch((e) => fail("reading the muted automations", e));
  /** Waits for pending mutes and, while no read has worked, reads the list again in turn with them; a failed read is logged. */
  const mutedKnown = () => {
    const read = muting.then(() => (storedMuted === null ? readMuted() : undefined));
    muting = read.catch(() => undefined);
    return read.catch((e) => fail("reading the muted automations", e));
  };

  /** Mutes or unmutes one automation once the list is read (again, when the first read failed); a failed read or save puts back what storage holds and rejects. */
  const mute = (machine: string, automation: string, on: boolean): Promise<void> => {
    const key = muteKey(machine, automation);
    const done = muting.then(async () => {
      if (storedMuted === null) await readMuted();
      const next = new Set(storedMuted);
      if (on) next.add(key);
      else next.delete(key);
      muted.set(next);
      try {
        await store.setItem(MUTED, JSON.stringify([...next]));
        storedMuted = next;
      } catch (e) {
        muted.set(storedMuted!);
        console.error(`notify: ${on ? "muting" : "unmuting"} automation ${key} failed: ${e}`);
        throw e;
      }
    });
    muting = done.catch(() => undefined);
    return done;
  };

  /** Saves run one after another; when the last one settles, the switch shows the value storage last took. */
  const set = (on: boolean) => {
    error.set(null);
    wanted.set(on);
    if (on) grant = ask(true);
    const n = ++latest;
    saving = saving.then(async () => {
      try {
        await store.setItem(KEY, on ? "on" : "off");
        stored = on;
      } catch (e) {
        fail(on ? "turning notifications on" : "turning notifications off", e);
      }
      if (n === latest) wanted.set(stored);
    });
    return saving;
  };

  /** Shows a notification for each session that turned to need the user and still does once the system answers, unless the user is viewing it; a press opens the session once its machine lists it on the current connection, unless the user picks another first. */
  const watch = (deps: {
    machines: () => readonly MachineSessions[];
    listed: (machine: string) => boolean;
    viewing: (machine: string, session: string) => boolean;
    selected: () => ThreadSelection | null;
    open: (sel: ThreadSelection) => void;
  }) => {
    /** The sessions last seen, by machine then id; an unchanged one is the same object. */
    let seen = new Map<string, Map<string, Session>>();
    const find = (machine: string, id: string) => deps.machines().find((m) => m.machine.id === machine)?.sessions.find((s) => s.id === id);
    const deliver = async (machine: string, s: Session, kind: NotifyKind, fresh: readonly string[]) => {
      const key = notifyId({ machine, session: s.id });
      const answer = await grant;
      await mutedKnown();
      const now = untracked(() => find(machine, s.id));
      const still = now !== undefined && (kind === "approval" ? fresh.some((id) => (now.permits ?? []).includes(id)) : now.ended === s.ended && now.attention === kind);
      if (answer !== "granted" || !untracked(wanted) || !still || untracked(() => deps.viewing(machine, s.id))) return;
      if (now.automation && untracked(muted).has(muteKey(machine, now.automation))) {
        console.info(`notify: no ${kind} notification of ${key}: its automation is muted`);
        return;
      }
      try {
        const shown = await api.show({ id: key, title: now.title, body: t(BODY[kind]) });
        if (!shown) console.error(`notify: the system did not take the ${kind} notification of ${key}`);
      } catch (e) {
        console.error(`notify: showing the ${kind} notification of ${key} failed: ${e}`);
      }
    };
    effect(() => {
      const all = deps.machines();
      const next = new Map<string, Map<string, Session>>();
      for (const m of all) {
        const before = seen.get(m.machine.id);
        next.set(m.machine.id, new Map(m.sessions.map((s) => [s.id, s])));
        for (const s of m.sessions) {
          const prev = before?.get(s.id);
          if (prev === s) continue;
          const kind = notifyKind(prev, s);
          const fresh = (s.permits ?? []).filter((id) => !(prev?.permits ?? []).includes(id));
          if (kind !== null && untracked(wanted)) void deliver(m.machine.id, s, kind, fresh);
        }
      }
      seen = next;
    });
    const pressed = signal<{ sel: ThreadSelection; from: ThreadSelection | null } | null>(null);
    effect(() => {
      const p = pressed();
      if (!p) return;
      const current = deps.selected();
      if (current?.machine !== p.from?.machine || current?.session !== p.from?.session || current?.thread !== p.from?.thread) {
        pressed.set(null);
        console.warn(`notify: dropped the pressed notification of ${p.sel.machine}/${p.sel.session}: another session was picked first`);
        return;
      }
      if (!deps.listed(p.sel.machine)) return;
      pressed.set(null);
      if (find(p.sel.machine, p.sel.session)) untracked(() => deps.open(p.sel));
      else console.error(`notify: the pressed notification names ${p.sel.machine}/${p.sel.session}, which its machine no longer lists`);
    });
    cleanup(
      api.on("press", (press) => {
        try {
          const sel = pressTarget(press.id);
          if (sel) pressed.set({ sel, from: untracked(deps.selected) });
          else console.error(`notify: a pressed notification ${press.id} names no session`);
        } catch (e) {
          console.error(`notify: reading the pressed notification ${press.id} failed: ${e}`);
        }
      }),
    );
  };

  return { wanted, permission, error, settled, set, watch, muted: (machine: string, automation: string) => muted().has(muteKey(machine, automation)), mute };
}

export type Notify = ReturnType<typeof createNotify>;
