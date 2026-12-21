import { signal } from "nsh";
import { Failed } from "../net/core";
import type { Answer } from "../protocol/Answer";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { Followup } from "../protocol/Followup";
import type { FollowupTurn } from "../protocol/FollowupTurn";

export type FollowupTarget = {
  machine: string;
  session: string;
};

export type FollowupRequest = (question: string, earlier: FollowupTurn[]) => Promise<Answer>;

/** The model and level a follow-up asks on; null keeps the session's. */
export type FollowupPick = { model: string | null; level: string | null };

/** The newest `earlier` turns whose `followup.ask` request with `params` fits `limit` bytes; older turns are left out. */
export function fitTurns(params: Omit<Followup, "earlier">, earlier: readonly FollowupTurn[], limit: number): FollowupTurn[] {
  let used = Buffer.byteLength(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, method: "followup.ask", params: { ...params, earlier: [] } }));
  let start = earlier.length;
  for (; start > 0; start--) {
    const next = used + Buffer.byteLength(JSON.stringify(earlier[start - 1])) + (start < earlier.length ? 1 : 0);
    if (next > limit) break;
    used = next;
  }
  if (start > 0) console.warn(`followup: ${start} earlier turns left out so the question fits one frame`);
  return earlier.slice(start);
}

export type FollowupErrorKey =
  | "followup.unavailable.no_fork"
  | "followup.unavailable.worker_mode"
  | "flow.stuck.needs_login"
  | "flow.stuck.mode_lost"
  | "followup.error.no_load"
  | "new.error.agent_disabled"
  | "new.error.model_disabled"
  | "new.error.unusable"
  | "followup.error.failed";

export type FollowupError = {
  key: FollowupErrorKey;
  raw: string | null;
  unavailable: boolean;
};

export type FollowupEntry = {
  key: string;
  id: number;
  question: string;
  status: "pending" | "answered" | "failed";
  answer: string | null;
  tokens: number | null;
  error: FollowupError | null;
};

const EMPTY: readonly FollowupEntry[] = [];

export function sessionFollowupKey(machine: string, session: string): string {
  return `${machine}:${session}`;
}

/** Maps a Core follow-up failure kind and raw message to a localized error key and optional raw detail. */
export function classifyFollowupError(kind: ErrorKind | null, message: string | null): FollowupError {
  const raw = message && message.length > 0 ? message : null;
  switch (kind) {
    case "no_fork":
      return { key: "followup.unavailable.no_fork", raw: null, unavailable: true };
    case "worker_mode_required":
      return { key: "followup.unavailable.worker_mode", raw: null, unavailable: true };
    case "needs_login":
      return { key: "flow.stuck.needs_login", raw, unavailable: false };
    case "mode_lost":
      return { key: "flow.stuck.mode_lost", raw: null, unavailable: false };
    case "no_load":
      return { key: "followup.error.no_load", raw: null, unavailable: false };
    case "agent_disabled":
      return { key: "new.error.agent_disabled", raw: null, unavailable: false };
    case "model_disabled":
      return { key: "new.error.model_disabled", raw: null, unavailable: false };
    case "unusable":
      return { key: "new.error.unusable", raw: null, unavailable: false };
    default:
      return { key: "followup.error.failed", raw, unavailable: false };
  }
}

type QueuedAsk = {
  id: number;
  question: string;
  request: FollowupRequest;
  done: () => void;
};

type Bucket = {
  entries: readonly FollowupEntry[];
  queue: QueuedAsk[];
  draining: boolean;
  draft: string;
  /** Monotonic epoch incremented per bucket so late replies never resurrect a deleted session. */
  epoch: number;
};

/** Per-session follow-up history and draft owned by the frontend; asks serialize per session so each carries completed earlier Q&A. */
export class FollowupStore {
  private readonly buckets = new Map<string, Bucket>();
  private readonly version = signal(0);
  private nextId = 1;
  private nextEpoch = 1;

  private bump(): void {
    this.version.set(this.version() + 1);
  }

  private ensure(key: string): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { entries: [], queue: [], draining: false, draft: "", epoch: this.nextEpoch++ };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  entries(key: string): readonly FollowupEntry[] {
    this.version();
    return this.buckets.get(key)?.entries ?? EMPTY;
  }

  draft(key: string): string {
    this.version();
    return this.buckets.get(key)?.draft ?? "";
  }

  setDraft(key: string, value: string): void {
    if (!key) return;
    const bucket = this.ensure(key);
    if (bucket.draft === value) return;
    bucket.draft = value;
    this.bump();
  }

  /** Enqueues a verbatim follow-up question for `key`; resolves after its turn settles or the session is pruned. */
  ask(key: string, question: string, request: FollowupRequest): Promise<void> {
    if (!key || question.trim().length === 0) return Promise.resolve();
    const bucket = this.ensure(key);
    const id = this.nextId++;
    const entry: FollowupEntry = { key: `f:${id}`, id, question, status: "pending", answer: null, tokens: null, error: null };
    bucket.draft = "";
    bucket.entries = [...bucket.entries, entry];
    let done!: () => void;
    const settled = new Promise<void>((resolve) => {
      done = resolve;
    });
    bucket.queue.push({ id, question, request, done });
    this.bump();
    if (!bucket.draining) {
      bucket.draining = true;
      void this.drain(key, bucket, bucket.epoch);
    }
    return settled;
  }

  private async drain(key: string, bucket: Bucket, epoch: number): Promise<void> {
    while (bucket.queue.length > 0) {
      if (this.buckets.get(key)?.epoch !== epoch) break;
      const item = bucket.queue.shift()!;
      const earlier: FollowupTurn[] = bucket.entries
        .filter((e) => e.status === "answered")
        .map((e) => ({ question: e.question, answer: e.answer ?? "" }));
      try {
        const reply = await item.request(item.question, earlier);
        const current = this.buckets.get(key);
        if (!current || current.epoch !== epoch) {
          item.done();
          break;
        }
        current.entries = current.entries.map((e) =>
          e.id === item.id ? { ...e, status: "answered", answer: reply.text, tokens: reply.tokens ?? null, error: null } : e,
        );
        this.bump();
      } catch (e) {
        console.error(`followup: ask failed for ${key}: ${e}`);
        const current = this.buckets.get(key);
        if (!current || current.epoch !== epoch) {
          item.done();
          break;
        }
        const kind = e instanceof Failed ? e.failure.kind : null;
        const detail = e instanceof Failed ? e.failure.message : e instanceof Error ? e.message : String(e);
        const error = classifyFollowupError(kind, detail);
        current.entries = current.entries.map((entry) => (entry.id === item.id ? { ...entry, status: "failed", error } : entry));
        this.bump();
      }
      item.done();
    }
    while (bucket.queue.length > 0) {
      bucket.queue.shift()!.done();
    }
    bucket.draining = false;
  }

  /** Drops follow-up state for sessions that no longer exist on `machine`. */
  pruneMachine(machine: string, liveSessionIds: readonly string[]): void {
    const live = new Set(liveSessionIds);
    const prefix = `${machine}:`;
    let changed = false;
    for (const key of Array.from(this.buckets.keys())) {
      if (key.startsWith(prefix) && !live.has(key.slice(prefix.length))) {
        this.buckets.delete(key);
        changed = true;
      }
    }
    if (changed) this.bump();
  }

  /** Removes all follow-up state belonging to a machine removed from the directory. */
  clearMachine(machine: string): void {
    const prefix = `${machine}:`;
    let changed = false;
    for (const key of Array.from(this.buckets.keys())) {
      if (key.startsWith(prefix)) {
        this.buckets.delete(key);
        changed = true;
      }
    }
    if (changed) this.bump();
  }
}
