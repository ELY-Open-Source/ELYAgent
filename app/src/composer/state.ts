import { signal, untracked } from "nsh";
import type { Chip } from "./Attachments";
import { mentioned } from "./Suggest";

export type ComposerState = {
  draft: (key: string) => string;
  /** Sets the draft and drops each file or folder the "@" menu wrote that it no longer names, so a reference deleted from the text never comes back. */
  setDraft: (key: string, value: string) => void;
  /** Changes with each new draft text; `clearDraftIf` clears the draft only while it is unchanged. */
  draftGen: (key: string) => number;
  clearDraftIf: (key: string, gen: number) => void;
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
  queueEditing: (key: string) => { id: string; text: string } | null;
  setQueueEditing: (key: string, next: { id: string; text: string } | null) => void;
  /** The attachments waiting with each session's draft. */
  chips: (key: string) => readonly Chip[];
  setChips: (key: string, next: readonly Chip[]) => void;
  /** Why images were not added, in order, until the next pick or send. */
  chipErrors: (key: string) => readonly string[];
  setChipErrors: (key: string, next: readonly string[]) => void;
  /** Starts a photo pick for `key`: `live` turns false once the key is pruned, and `end` forgets the pick. */
  beginPick: (key: string) => { live: () => boolean; end: () => void };
};

/** Per-session reactive state shared across Composer mounts; per-key monotonic tokens isolate machines and stop stale `finally` clears. */
export function createComposerState(): ComposerState {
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
  const queueEdits = signal<ReadonlyMap<string, { id: string; text: string }>>(new Map());
  const chips = signal<ReadonlyMap<string, readonly Chip[]>>(new Map());
  const chipErrors = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const picks = new Map<string, Set<{ dead: boolean }>>();
  const put = <T,>(sig: { (): ReadonlyMap<string, T>; set: (v: ReadonlyMap<string, T>) => void }, key: string, value: T | null) =>
    untracked(() => {
      const next = new Map(sig());
      if (value === null) next.delete(key);
      else next.set(key, value);
      sig.set(next);
    });

  const setDraft = (key: string, value: string) =>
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
    });

  const clearDraftIf = (key: string, gen: number) => {
    if ((gens.get(key) ?? 0) === gen) setDraft(key, "");
  };

  const setChips = (key: string, next: readonly Chip[]) =>
    untracked(() => {
      const kept = new Set(next.map((c) => c.id));
      for (const c of chips().get(key) ?? []) if (c.url && !kept.has(c.id)) URL.revokeObjectURL(c.url);
      put(chips, key, next.length ? next : null);
    });

  const prunePrefix = (prefix: string, keep?: ReadonlySet<string>) => {
    const drop = (key: string) => key.startsWith(prefix) && (!keep || !keep.has(key));
    for (const key of untracked(chips).keys()) if (drop(key)) setChips(key, []);
    for (const key of untracked(chipErrors).keys()) if (drop(key)) put(chipErrors, key, null);
    for (const [key, list] of picks) if (drop(key)) for (const p of list) p.dead = true;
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
    setDraft,
    draftGen: (key) => gens.get(key) ?? 0,
    clearDraftIf,
    prunePrefix,
    sending,
    beginSending: (key) => beginFlag(sending, key),
    endSending: (key, tok) => endFlag(sending, key, tok),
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
