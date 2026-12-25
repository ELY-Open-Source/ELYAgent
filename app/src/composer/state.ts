import { signal, untracked, type StorageModule } from "nsh";
import { fileChip, type Chip } from "./Attachments";
import { mentioned } from "./Suggest";

/** Where drafts outlive the app (A78): `draft:<machine>:<session>`, a new session's as `draft:<machine>:new`. */
type DraftStore = Pick<StorageModule, "getItem" | "setItem" | "removeItem" | "keys">;
export const DRAFT_SAVE_MS = 400;

export type ComposerState = {
  draft: (key: string) => string;
  /** Puts the stored draft of `key` back when `key` has none in memory and no send holds it. */
  restore: (key: string) => void;
  /** The stored drafts are read: before that a change to a draft would take the place of the stored one. */
  loaded: () => boolean;
  /** Settles once they are. */
  whenLoaded: Promise<void>;
  /** Drops the text of `key` from memory only; its stored draft stays. */
  forget: (key: string) => void;
  /** Writes every draft change still waiting for its 400 ms. */
  flushAll: () => Promise<void>;
  /** Sets the draft and drops each file or folder the "@" menu wrote that it no longer names, so a reference deleted from the text never comes back. */
  setDraft: (key: string, value: string) => void;
  /** Rewrites the draft `key` once what is stored of it is read, so that nothing stored is lost; not when the draft is gone by then. */
  append: (key: string, make: (draft: string) => string) => Promise<void>;
  /** Changes with each new draft text or set of file references; `clearDraftIf` clears the draft in memory only while it is unchanged. */
  draftGen: (key: string) => number;
  clearDraftIf: (key: string, gen: number) => void;
  /** After a send went out: removes the stored draft it began with unless that was written since. */
  dropSent: (key: string) => void;
  /** Makes room for the new-session draft `to`: every other one goes, and `from`, the draft it takes the place of and its machine, hands over its attachments unless it is being sent or its text stays on another machine. */
  renew: (to: string, from: { key: string; machine: string | null } | null) => void;
  prunePrefix: (prefix: string, keep?: ReadonlySet<string>) => void;
  sending: () => ReadonlyMap<string, number>;
  beginSending: (key: string) => number;
  endSending: (key: string, tok: number) => void;
  stopping: () => ReadonlyMap<string, number>;
  beginStopping: (key: string) => number;
  endStopping: (key: string, tok: number) => void;
  pendingGoal: () => ReadonlyMap<string, { value: boolean; token: number }>;
  beginPendingGoal: (key: string, value: boolean) => number;
  endPendingGoal: (key: string, tok: number) => void;
  pendingConfig: () => ReadonlyMap<string, number>;
  beginPendingConfig: (key: string) => number;
  endPendingConfig: (key: string, tok: number) => void;
  pendingSwarm: () => ReadonlyMap<string, { value: boolean; token: number }>;
  beginPendingSwarm: (key: string, value: boolean) => number;
  endPendingSwarm: (key: string, tok: number) => void;
  /** One queue change in flight per session, with its error and the message being edited. */
  pendingQueue: () => ReadonlyMap<string, number>;
  beginPendingQueue: (key: string) => number;
  endPendingQueue: (key: string, tok: number) => void;
  queueError: (key: string) => string | null;
  setQueueError: (key: string, message: string | null) => void;
  queueEditing: (key: string) => QueueEdit | null;
  setQueueEditing: (key: string, next: QueueEdit | null) => void;
  /** Why the last stop failed, with the session's `active` time when it was asked. */
  stopError: (key: string) => StopError | null;
  setStopError: (key: string, error: StopError | null) => void;
  /** The attachments waiting with each session's draft. */
  chips: (key: string) => readonly Chip[];
  setChips: (key: string, next: readonly Chip[]) => void;
  /** Why images were not added, in order, until the next pick or send. */
  chipErrors: (key: string) => readonly string[];
  setChipErrors: (key: string, next: readonly string[]) => void;
  /** Starts a photo pick for `key`, which follows its draft to the one that takes over its attachments (`renew`): `live` turns false once the key is pruned, and `end` forgets the pick. */
  beginPick: (key: string) => { key: () => string; live: () => boolean; end: () => void };
  /** Images or files are being read for `key`: a send now would leave them to the next message. */
  picking: (key: string) => boolean;
};

/** A queued message being edited: its text now and when the edit began. */
export type QueueEdit = { id: string; text: string; was: string };

type StopError = { message: string; at: number | null };

/** A draft as stored: its text and the files the "@" menu wrote in it; images are never stored. */
type Stored = { text: string; files: readonly string[] };
/** Starts a stored draft that is JSON rather than its bare text. */
const MARK = "\u001f";
const encode = (d: Stored) => (d.files.length || d.text.startsWith(MARK) ? MARK + JSON.stringify(d) : d.text);
/** A stored draft; anything `encode` would not write, as an older version's text that starts with MARK, is bare text. */
const decode = (raw: string): Stored => {
  const bare: Stored = { text: raw, files: [] };
  if (!raw.startsWith(MARK)) return bare;
  try {
    const d = JSON.parse(raw.slice(MARK.length)) as Partial<Stored> | null;
    if (typeof d?.text !== "string" || !Array.isArray(d.files) || !d.files.every((path) => typeof path === "string")) return bare;
    const found: Stored = { text: d.text, files: d.files };
    return encode(found) === raw ? found : bare;
  } catch {
    return bare;
  }
};
const files = (list: readonly Chip[]) => list.flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : []));

/** Per-session reactive state shared across Composer mounts; per-key monotonic tokens isolate machines and stop stale `finally` clears. */
export function createComposerState(persist?: { store: DraftStore; machine: () => string | null }): ComposerState {
  let seq = 0;
  const drafts = signal<ReadonlyMap<string, string>>(new Map());
  const gens = new Map<string, number>();
  const queueErrors = signal<ReadonlyMap<string, string>>(new Map());
  const queueEdits = signal<ReadonlyMap<string, QueueEdit>>(new Map());
  const stopErrors = signal<ReadonlyMap<string, StopError>>(new Map());
  const chips = signal<ReadonlyMap<string, readonly Chip[]>>(new Map());
  const chipErrors = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const picks = new Map<string, Set<{ key: string; dead: boolean }>>();
  const pickRev = signal(0);
  const picksMoved = () => untracked(() => pickRev.set(pickRev() + 1));
  const saved = new Map<string, Stored>();
  const savedRev = signal(0);
  /** Writes per stored draft since start. */
  const touched = new Map<string, number>();
  const known = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const lists = new Map<string, ReadonlySet<string>>();
  /** The stored draft and its write count each send in flight began with, by key. */
  const held = new Map<string, { sk: string; n: number }>();
  /** Where each draft in memory was last stored or read from: a new-session draft keeps its stored copy on the machine it was typed on until the next edit moves it. */
  const origin = new Map<string, string>();
  const loaded = signal(!persist);
  let read = Promise.resolve();
  const home = (key: string) => {
    if (!key.startsWith("new:")) return `draft:${key}`;
    const m = persist?.machine();
    return m ? `draft:${m}:new` : null;
  };
  const flush = (sk: string) => {
    clearTimeout(timers.get(sk));
    timers.delete(sk);
    const v = saved.get(sk);
    return (v ? persist!.store.setItem(sk, encode(v)) : persist!.store.removeItem(sk)).catch((e: unknown) => console.error(`composer: saving draft ${sk} failed: ${e}`));
  };
  const keep = (sk: string, value: Stored | null, now: boolean) => {
    touched.set(sk, (touched.get(sk) ?? 0) + 1);
    if (value) saved.set(sk, value);
    else (saved.delete(sk), known.delete(sk));
    if (now) return void flush(sk);
    clearTimeout(timers.get(sk));
    timers.set(sk, setTimeout(() => flush(sk), DRAFT_SAVE_MS));
  };
  const sweep = (prefix: string, live: ReadonlySet<string>) => {
    for (const sk of new Set([...saved.keys(), ...timers.keys(), ...known])) {
      const key = sk.slice("draft:".length);
      if (key.startsWith(prefix) && key !== `${prefix}new` && !live.has(key)) keep(sk, null, true);
    }
  };
  if (persist) {
    read = (async () => {
      for (const sk of await persist.store.keys()) {
        if (!sk.startsWith("draft:")) continue;
        if (!touched.has(sk)) known.add(sk);
        const v = await persist.store.getItem(sk).then((raw) => (raw ? decode(raw) : null)).catch((e: unknown) => console.error(`composer: reading draft ${sk} failed: ${e}`));
        if (v && !touched.has(sk)) saved.set(sk, v);
      }
    })()
      .catch((e: unknown) => console.error(`composer: listing drafts failed: ${e}`))
      .finally(() => {
        loaded.set(true);
        for (const [prefix, live] of lists) sweep(prefix, live);
        savedRev.set(savedRev() + 1);
      });
  }
  const put = <T,>(sig: { (): ReadonlyMap<string, T>; set: (v: ReadonlyMap<string, T>) => void }, key: string, value: T | null) =>
    untracked(() => {
      const next = new Map(sig());
      if (value === null) next.delete(key);
      else next.set(key, value);
      sig.set(next);
    });

  /** One lock per key: a later `begin` takes it over, and only its own token ends it. */
  const locks = <T,>(of: (token: number, value: boolean) => T, token: (held: T) => number) => {
    const held = signal<ReadonlyMap<string, T>>(new Map());
    const begin = (key: string, value = false) => {
      const tok = ++seq;
      put(held, key, of(tok, value));
      return tok;
    };
    const end = (key: string, tok: number) => {
      const cur = untracked(held).get(key);
      if (cur !== undefined && token(cur) === tok) put(held, key, null);
    };
    return { held, begin, end };
  };
  const flag = () => locks((token) => token, (token) => token);
  const choice = () => locks((token, value) => ({ value, token }), (held) => held.token);
  const sending = flag();
  const stopping = flag();
  const pendingConfig = flag();
  const pendingQueue = flag();
  const pendingGoal = choice();
  const pendingSwarm = choice();

  const write = (key: string, value: string, store: boolean) =>
    untracked(() => {
      const list = chips().get(key) ?? [];
      const paths = files(list);
      const named = new Set(paths.length ? mentioned(value, paths) : []);
      if (paths.some((p) => !named.has(p))) putChips(key, list.filter((c) => c.attach.kind !== "file" || named.has(c.attach.path)));
      const cur = drafts();
      if ((cur.get(key) ?? "") === value) return;
      gens.set(key, ++seq);
      put(drafts, key, value || null);
      const sk = store && persist ? home(key) : null;
      if (!sk) return;
      const was = origin.get(key);
      if (was && was !== sk && saved.get(was)?.text === (cur.get(key) ?? "")) keep(was, null, false);
      keep(sk, value ? { text: value, files: files(chips().get(key) ?? []) } : null, false);
      origin.set(key, sk);
    });
  const setDraft = (key: string, value: string) => write(key, value, true);

  const clearDraftIf = (key: string, gen: number) => {
    if ((gens.get(key) ?? 0) === gen) write(key, "", false);
  };

  const dropSent = (key: string) => {
    const h = held.get(key);
    if (h && (touched.get(h.sk) ?? 0) === h.n) keep(h.sk, null, true);
  };

  const restore = (key: string) => {
    if (!persist) return;
    savedRev();
    const sk = home(key);
    if (!sk || untracked(drafts).has(key) || [...held.values()].some((h) => h.sk === sk)) return;
    const v = saved.get(sk);
    if (!v) return;
    untracked(() => {
      gens.set(key, ++seq);
      origin.set(key, sk);
      put(drafts, key, v.text);
      const list = chips().get(key) ?? [];
      const have = new Set(files(list));
      const lost = v.files.filter((path) => !have.has(path));
      if (lost.length) putChips(key, [...list, ...lost.map(fileChip)]);
    });
  };

  const putChips = (key: string, next: readonly Chip[]) =>
    untracked(() => {
      const prev = chips().get(key) ?? [];
      const kept = new Set(next.map((c) => c.id));
      for (const c of prev) if (c.url && !kept.has(c.id)) URL.revokeObjectURL(c.url);
      const refs = files(next);
      const changed = files(prev).join("\n") !== refs.join("\n");
      if (changed) gens.set(key, ++seq);
      put(chips, key, next.length ? next : null);
      return changed ? refs : null;
    });
  /** Sets the chips; changed file references are stored with the draft that names them. */
  const setChips = (key: string, next: readonly Chip[]) => {
    const refs = putChips(key, next);
    const sk = origin.get(key);
    const text = sk && saved.get(sk)?.text;
    if (refs && sk && text && text === untracked(drafts).get(key)) keep(sk, { text, files: refs }, false);
  };

  const prunePrefix = (prefix: string, keep?: ReadonlySet<string>) => {
    if (persist && keep) {
      lists.set(prefix, keep);
      if (untracked(loaded)) sweep(prefix, keep);
    }
    const drop = (key: string) => key.startsWith(prefix) && (!keep || !keep.has(key));
    for (const key of untracked(chips).keys()) if (drop(key)) putChips(key, []);
    for (const key of untracked(chipErrors).keys()) if (drop(key)) put(chipErrors, key, null);
    for (const [key, list] of picks) if (drop(key)) for (const p of list) p.dead = true;
    picksMoved();
    for (const key of [...gens.keys()]) if (drop(key)) gens.delete(key);
    for (const key of [...origin.keys()]) if (drop(key)) origin.delete(key);
    for (const key of untracked(drafts).keys()) if (drop(key)) put(drafts, key, null);
  };

  const renew = (to: string, from: { key: string; machine: string | null } | null) => {
    const sk = home(to);
    const at = from && origin.get(from.key);
    /** The draft's text is stored on another machine now: a cleared or sent text leaves its place in `origin` but nothing there. */
    const apart = from && at && at !== sk && saved.get(at)?.text === (untracked(drafts).get(from.key) ?? "");
    if (from && !apart && sk === `draft:${from.machine}:new` && !untracked(sending.held).has(from.key)) {
      const list = untracked(chips).get(from.key);
      if (list) {
        put(chips, from.key, null);
        put(chips, to, list);
      }
      const reading = picks.get(from.key);
      if (reading && from.key !== to) {
        picks.delete(from.key);
        for (const p of reading) p.key = to;
        picks.set(to, new Set([...(picks.get(to) ?? []), ...reading]));
      }
    }
    prunePrefix("new:", new Set([to]));
  };

  const beginPick: ComposerState["beginPick"] = (key) => {
    const p = { key, dead: false };
    const list = picks.get(key) ?? new Set();
    picks.set(key, list.add(p));
    picksMoved();
    return {
      key: () => p.key,
      live: () => !p.dead,
      end: () => {
        const list = picks.get(p.key);
        list?.delete(p);
        if (!list?.size) picks.delete(p.key);
        picksMoved();
      },
    };
  };
  const append: ComposerState["append"] = async (key, make) => {
    const pick = beginPick(key);
    try {
      await read;
      if (!pick.live()) return void console.error(`composer: what was to go into the draft of ${key} is not added, the draft is gone`);
      restore(pick.key());
      setDraft(pick.key(), make(untracked(drafts).get(pick.key()) ?? ""));
    } finally {
      pick.end();
    }
  };
  return {
    draft: (key) => drafts().get(key) ?? "",
    restore,
    loaded,
    whenLoaded: read,
    forget: (key) =>
      untracked(() => {
        origin.delete(key);
        if (drafts().has(key)) put(drafts, key, null);
      }),
    flushAll: () => Promise.all([...timers.keys()].map(flush)).then(() => {}),
    setDraft,
    draftGen: (key) => gens.get(key) ?? 0,
    clearDraftIf,
    dropSent,
    renew,
    prunePrefix,
    sending: sending.held,
    beginSending: (key) => {
      const sk = origin.get(key);
      if (sk && saved.get(sk)?.text === untracked(drafts).get(key)) held.set(key, { sk, n: touched.get(sk) ?? 0 });
      return sending.begin(key);
    },
    endSending: (key, tok) => {
      if (untracked(sending.held).get(key) !== tok) return;
      sending.end(key, tok);
      if (held.delete(key)) savedRev.set(untracked(savedRev) + 1);
    },
    stopping: stopping.held,
    beginStopping: stopping.begin,
    endStopping: stopping.end,
    pendingGoal: pendingGoal.held,
    beginPendingGoal: pendingGoal.begin,
    endPendingGoal: pendingGoal.end,
    pendingConfig: pendingConfig.held,
    beginPendingConfig: pendingConfig.begin,
    endPendingConfig: pendingConfig.end,
    pendingSwarm: pendingSwarm.held,
    beginPendingSwarm: pendingSwarm.begin,
    endPendingSwarm: pendingSwarm.end,
    pendingQueue: pendingQueue.held,
    beginPendingQueue: pendingQueue.begin,
    endPendingQueue: pendingQueue.end,
    queueError: (key) => queueErrors().get(key) ?? null,
    setQueueError: (key, message) => put(queueErrors, key, message),
    queueEditing: (key) => queueEdits().get(key) ?? null,
    setQueueEditing: (key, next) => put(queueEdits, key, next),
    stopError: (key) => stopErrors().get(key) ?? null,
    setStopError: (key, error) => put(stopErrors, key, error),
    chips: (key) => chips().get(key) ?? [],
    setChips,
    chipErrors: (key) => chipErrors().get(key) ?? [],
    setChipErrors: (key, next) => put(chipErrors, key, next.length ? next : null),
    append,
    beginPick,
    picking: (key) => {
      pickRev();
      return [...(picks.get(key) ?? [])].some((p) => !p.dead);
    },
  };
}
