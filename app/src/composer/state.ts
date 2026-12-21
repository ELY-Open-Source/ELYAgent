import { signal, untracked, type StorageModule } from "nsh";
import type { Chip } from "./Attachments";
import { mentioned } from "./Suggest";

/** Where drafts outlive the app (A78): `draft:<machine>:<session>`, a new session's as `draft:<machine>:new`. */
export type DraftStore = Pick<StorageModule, "getItem" | "setItem" | "removeItem" | "keys">;
export const DRAFT_SAVE_MS = 400;

export type ComposerState = {
  draft: (key: string) => string;
  /** Puts the stored draft of `key` back when `key` has none in memory and no send holds it. */
  restore: (key: string) => void;
  /** Drops the text of `key` from memory only; its stored draft stays. */
  forget: (key: string) => void;
  /** Writes every draft change still waiting for its 400 ms. */
  flushAll: () => Promise<void>;
  /** Sets the draft and drops each file or folder the "@" menu wrote that it no longer names, so a reference deleted from the text never comes back. */
  setDraft: (key: string, value: string) => void;
  /** Changes with each new draft text or set of file references; `clearDraftIf` clears the draft in memory only while it is unchanged. */
  draftGen: (key: string) => number;
  clearDraftIf: (key: string, gen: number) => void;
  /** After a send went out: removes the stored draft it began with unless that was written since. */
  dropSent: (key: string) => void;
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
  /** Starts a photo pick for `key`: `live` turns false once the key is pruned, and `end` forgets the pick. */
  beginPick: (key: string) => { live: () => boolean; end: () => void };
};

/** A queued message being edited: its text now and when the edit began. */
export type QueueEdit = { id: string; text: string; was: string };

export type StopError = { message: string; at: number | null };

/** Per-session reactive state shared across Composer mounts; per-key monotonic tokens isolate machines and stop stale `finally` clears. */
export function createComposerState(persist?: { store: DraftStore; machine: () => string | null }): ComposerState {
  let seq = 0;
  const drafts = signal<ReadonlyMap<string, string>>(new Map());
  const gens = new Map<string, number>();
  const sending = signal<ReadonlyMap<string, number>>(new Map());
  const stopping = signal<ReadonlyMap<string, number>>(new Map());
  const pendingGoal = signal<ReadonlyMap<string, { value: boolean; token: number }>>(new Map());
  const pendingConfig = signal<ReadonlyMap<string, number>>(new Map());
  const pendingSwarm = signal<ReadonlyMap<string, { value: boolean; token: number }>>(new Map());
  const pendingQueue = signal<ReadonlyMap<string, number>>(new Map());
  const queueErrors = signal<ReadonlyMap<string, string>>(new Map());
  const queueEdits = signal<ReadonlyMap<string, QueueEdit>>(new Map());
  const stopErrors = signal<ReadonlyMap<string, StopError>>(new Map());
  const chips = signal<ReadonlyMap<string, readonly Chip[]>>(new Map());
  const chipErrors = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const picks = new Map<string, Set<{ dead: boolean }>>();
  const saved = new Map<string, string>();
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
  let loaded = false;
  const home = (key: string) => {
    if (!key.startsWith("new:")) return `draft:${key}`;
    const m = persist?.machine();
    return m ? `draft:${m}:new` : null;
  };
  const flush = (sk: string) => {
    clearTimeout(timers.get(sk));
    timers.delete(sk);
    const v = saved.get(sk);
    return (v ? persist!.store.setItem(sk, v) : persist!.store.removeItem(sk)).catch((e: unknown) => console.error(`composer: saving draft ${sk} failed: ${e}`));
  };
  const keep = (sk: string, value: string, now: boolean) => {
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
      if (key.startsWith(prefix) && key !== `${prefix}new` && !live.has(key)) keep(sk, "", true);
    }
  };
  if (persist) {
    void (async () => {
      for (const sk of await persist.store.keys()) {
        if (!sk.startsWith("draft:")) continue;
        if (!touched.has(sk)) known.add(sk);
        const v = await persist.store.getItem(sk).catch((e: unknown) => console.error(`composer: reading draft ${sk} failed: ${e}`));
        if (v && !touched.has(sk)) saved.set(sk, v);
      }
    })()
      .catch((e: unknown) => console.error(`composer: listing drafts failed: ${e}`))
      .finally(() => {
        loaded = true;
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

  const write = (key: string, value: string, store: boolean) =>
    untracked(() => {
      const list = chips().get(key) ?? [];
      const paths = list.flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : []));
      const named = new Set(paths.length ? mentioned(value, paths) : []);
      if (paths.some((p) => !named.has(p))) setChips(key, list.filter((c) => c.attach.kind !== "file" || named.has(c.attach.path)));
      const cur = drafts();
      if ((cur.get(key) ?? "") === value) return;
      gens.set(key, ++seq);
      const next = new Map(cur);
      if (value) next.set(key, value);
      else next.delete(key);
      drafts.set(next);
      const sk = store && persist ? home(key) : null;
      if (!sk) return;
      const was = origin.get(key);
      if (was && was !== sk && saved.get(was) === (cur.get(key) ?? "")) keep(was, "", false);
      keep(sk, value, false);
      origin.set(key, sk);
    });
  const setDraft = (key: string, value: string) => write(key, value, true);

  const clearDraftIf = (key: string, gen: number) => {
    if ((gens.get(key) ?? 0) === gen) write(key, "", false);
  };

  const dropSent = (key: string) => {
    const h = held.get(key);
    if (h && (touched.get(h.sk) ?? 0) === h.n) keep(h.sk, "", true);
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
      drafts.set(new Map(drafts()).set(key, v));
    });
  };

  const files = (list: readonly Chip[]) => list.flatMap((c) => (c.attach.kind === "file" ? [c.attach.path] : [])).join("\n");
  const setChips = (key: string, next: readonly Chip[]) =>
    untracked(() => {
      const prev = chips().get(key) ?? [];
      const kept = new Set(next.map((c) => c.id));
      for (const c of prev) if (c.url && !kept.has(c.id)) URL.revokeObjectURL(c.url);
      if (files(prev) !== files(next)) gens.set(key, ++seq);
      put(chips, key, next.length ? next : null);
    });

  const prunePrefix = (prefix: string, keep?: ReadonlySet<string>) => {
    if (persist && keep) {
      lists.set(prefix, keep);
      if (loaded) sweep(prefix, keep);
    }
    const drop = (key: string) => key.startsWith(prefix) && (!keep || !keep.has(key));
    for (const key of untracked(chips).keys()) if (drop(key)) setChips(key, []);
    for (const key of untracked(chipErrors).keys()) if (drop(key)) put(chipErrors, key, null);
    for (const [key, list] of picks) if (drop(key)) for (const p of list) p.dead = true;
    for (const key of [...gens.keys()]) if (drop(key)) gens.delete(key);
    for (const key of [...origin.keys()]) if (drop(key)) origin.delete(key);
    const cur = drafts();
    let changed = false;
    const next = new Map(cur);
    for (const key of cur.keys()) {
      if (key.startsWith(prefix) && (!keep || !keep.has(key))) {
        next.delete(key);
        changed = true;
      }
    }
    if (changed) drafts.set(next);
  };

  const beginFlag = (sig: typeof sending, key: string): number => {
    const tok = ++seq;
    untracked(() => {
      const next = new Map(sig());
      next.set(key, tok);
      sig.set(next);
    });
    return tok;
  };

  const endFlag = (sig: typeof sending, key: string, tok: number) => {
    untracked(() => {
      if (sig().get(key) !== tok) return;
      const next = new Map(sig());
      next.delete(key);
      sig.set(next);
    });
  };

  const beginPendingBool = (sig: typeof pendingGoal, key: string, value: boolean): number => {
    const tok = ++seq;
    untracked(() => {
      const next = new Map(sig());
      next.set(key, { value, token: tok });
      sig.set(next);
    });
    return tok;
  };

  const endPendingBool = (sig: typeof pendingGoal, key: string, tok: number) => {
    untracked(() => {
      if (sig().get(key)?.token !== tok) return;
      const next = new Map(sig());
      next.delete(key);
      sig.set(next);
    });
  };

  return {
    draft: (key) => drafts().get(key) ?? "",
    restore,
    forget: (key) =>
      untracked(() => {
        origin.delete(key);
        if (!drafts().has(key)) return;
        const next = new Map(drafts());
        next.delete(key);
        drafts.set(next);
      }),
    flushAll: () => Promise.all([...timers.keys()].map(flush)).then(() => {}),
    setDraft,
    draftGen: (key) => gens.get(key) ?? 0,
    clearDraftIf,
    dropSent,
    prunePrefix,
    sending,
    beginSending: (key) => {
      const sk = origin.get(key);
      if (sk && saved.get(sk) === untracked(drafts).get(key)) held.set(key, { sk, n: touched.get(sk) ?? 0 });
      return beginFlag(sending, key);
    },
    endSending: (key, tok) => {
      if (untracked(sending).get(key) !== tok) return;
      endFlag(sending, key, tok);
      if (held.delete(key)) savedRev.set(untracked(savedRev) + 1);
    },
    stopping,
    beginStopping: (key) => beginFlag(stopping, key),
    endStopping: (key, tok) => endFlag(stopping, key, tok),
    pendingGoal,
    beginPendingGoal: (key, value) => beginPendingBool(pendingGoal, key, value),
    endPendingGoal: (key, tok) => endPendingBool(pendingGoal, key, tok),
    pendingConfig,
    beginPendingConfig: (key) => beginFlag(pendingConfig, key),
    endPendingConfig: (key, tok) => endFlag(pendingConfig, key, tok),
    pendingSwarm,
    beginPendingSwarm: (key, value) => beginPendingBool(pendingSwarm, key, value),
    endPendingSwarm: (key, tok) => endPendingBool(pendingSwarm, key, tok),
    pendingQueue,
    beginPendingQueue: (key) => beginFlag(pendingQueue, key),
    endPendingQueue: (key, tok) => endFlag(pendingQueue, key, tok),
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
    beginPick: (key) => {
      const p = { dead: false };
      const list = picks.get(key) ?? new Set();
      picks.set(key, list.add(p));
      return {
        live: () => !p.dead,
        end: () => {
          list.delete(p);
          if (!list.size) picks.delete(key);
        },
      };
    },
  };
}
