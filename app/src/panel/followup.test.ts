import { expect, test } from "nsh/test";
import { Failed } from "../net/core";
import type { Answer } from "../protocol/Answer";
import type { FollowupTurn } from "../protocol/FollowupTurn";
import { classifyFollowupError, FollowupStore, sessionFollowupKey } from "./followup";

test("classifyFollowupError maps capability unavailability and retryable errors", () => {
  expect(classifyFollowupError("no_fork", "no fork")).toEqual({
    key: "followup.unavailable.no_fork",
    raw: null,
    unavailable: true,
  });
  expect(classifyFollowupError("worker_mode_required", "missing mode")).toEqual({
    key: "followup.unavailable.worker_mode",
    raw: null,
    unavailable: true,
  });
  expect(classifyFollowupError("needs_login", "Please log in to use Devin")).toEqual({
    key: "flow.stuck.needs_login",
    raw: "Please log in to use Devin",
    unavailable: false,
  });
  expect(classifyFollowupError("mode_lost", "left")).toEqual({
    key: "flow.stuck.mode_lost",
    raw: null,
    unavailable: false,
  });
  expect(classifyFollowupError("no_load", "unsupported")).toEqual({
    key: "followup.error.no_load",
    raw: null,
    unavailable: false,
  });
  expect(classifyFollowupError("agent", "crash")).toEqual({
    key: "followup.error.failed",
    raw: "crash",
    unavailable: false,
  });
});

test("FollowupStore preserves verbatim whitespace, serializes queued asks, and forwards completed earlier turns", async () => {
  const store = new FollowupStore();
  const s1 = sessionFollowupKey("local", "s1");
  const s2 = sessionFollowupKey("local", "s2");
  const calls: Array<{ question: string; earlier: FollowupTurn[] }> = [];

  let resolveFirst!: (a: Answer) => void;
  const first = new Promise<Answer>((r) => (resolveFirst = r));

  store.setDraft(s1, "    def f():\n        pass\n");
  store.setDraft(s2, "draft for s2");

  const p1 = store.ask(s1, store.draft(s1), (question, earlier) => {
    calls.push({ question, earlier });
    return first;
  });
  // Queue a second question while the first is still in flight; it must wait for the first answer.
  const p2 = store.ask(s1, "Any edge cases?", async (question, earlier) => {
    calls.push({ question, earlier });
    return { text: "None.", tokens: null };
  });

  expect(calls).toEqual([{ question: "    def f():\n        pass\n", earlier: [] }]);
  expect(store.draft(s1)).toBe("");
  expect(store.draft(s2)).toBe("draft for s2");
  expect(store.entries(s1)).toHaveLength(2);
  expect(store.entries(s1)[0].status).toBe("pending");
  expect(store.entries(s1)[1].status).toBe("pending");

  resolveFirst({ text: "Looks valid.", tokens: 42 });
  await Promise.all([p1, p2]);

  expect(calls).toEqual([
    { question: "    def f():\n        pass\n", earlier: [] },
    { question: "Any edge cases?", earlier: [{ question: "    def f():\n        pass\n", answer: "Looks valid." }] },
  ]);
  expect(store.entries(s1)[0]).toMatchObject({
    question: "    def f():\n        pass\n",
    status: "answered",
    answer: "Looks valid.",
    tokens: 42,
    error: null,
  });
  expect(store.entries(s1)[1]).toMatchObject({
    question: "Any edge cases?",
    status: "answered",
    answer: "None.",
    tokens: null,
    error: null,
  });
  expect(store.entries(s2)).toHaveLength(0);
});

test("FollowupStore shows capability failures per answer without locking out later retries and omits failed turns from earlier", async () => {
  const store = new FollowupStore();
  const k = sessionFollowupKey("local", "s1");
  const seenEarlier: FollowupTurn[][] = [];

  await store.ask(k, "Check?", async (_, earlier) => {
    seenEarlier.push(earlier);
    throw new Failed({ kind: "worker_mode_required", message: "missing worker mode" });
  });
  expect(store.entries(k)[0]).toMatchObject({
    status: "failed",
    error: { key: "followup.unavailable.worker_mode", raw: null, unavailable: true },
  });

  // Asking again on the same session without reconnect reaches Core immediately and succeeds once fixed.
  await store.ask(k, "Works now?", async (_, earlier) => {
    seenEarlier.push(earlier);
    return { text: "Yes!", tokens: 9 };
  });
  expect(seenEarlier).toEqual([[], []]);
  expect(store.entries(k)[1]).toMatchObject({ status: "answered", answer: "Yes!", tokens: 9 });
});

test("FollowupStore prunes deleted sessions, skips queued asks for them, and clears removed machines", async () => {
  const store = new FollowupStore();
  const s1 = sessionFollowupKey("local", "s1");
  const s2 = sessionFollowupKey("local", "s2");
  const remote = sessionFollowupKey("mac", "r1");

  let finish!: (a: Answer) => void;
  let secondCalled = false;
  const inflight = store.ask(s1, "Still running?", () => new Promise<Answer>((r) => (finish = r)));
  const queued = store.ask(s1, "Queued behind it", async () => {
    secondCalled = true;
    return { text: "never", tokens: null };
  });
  await store.ask(s2, "Keep me", async () => ({ text: "Kept", tokens: 7 }));
  await store.ask(remote, "On mac", async () => ({ text: "Remote", tokens: 3 }));

  store.pruneMachine("local", ["s2"]);
  finish({ text: "Too late", tokens: 9 });
  await Promise.all([inflight, queued]);

  expect(secondCalled).toBe(false);
  expect(store.entries(s1)).toHaveLength(0);
  expect(store.entries(s2)).toHaveLength(1);
  expect(store.entries(remote)).toHaveLength(1);

  store.clearMachine("mac");
  expect(store.entries(remote)).toHaveLength(0);
});
