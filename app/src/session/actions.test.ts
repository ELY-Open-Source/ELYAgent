import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Core } from "../net/core";
import type { ThreadSelection } from "../tree/model";
import { createSessionActions } from "./actions";

test("createSessionActions sends session.config, surfaces failure for active session only, and clears on retry or switch", async () => {
  const sel = signal<ThreadSelection | null>({ machine: "local", session: "s1", thread: "main" });
  const calls: { method: string; params: unknown }[] = [];
  let failNext = false;
  let hold: (() => void) | null = null;
  let online = true;

  const fakeCore = {
    call: (method: string, params: unknown) => {
      calls.push({ method, params });
      if (hold) {
        return new Promise<void>((_, reject) => {
          hold = () => reject(new Error("late failure"));
        });
      }
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("rejected"));
      }
      return Promise.resolve();
    },
  } as unknown as Core;

  const actions = createSessionActions({
    selected: sel,
    coreFor: () => (online ? fakeCore : null),
    onDraftGoal: () => {},
  });

  await actions.updateConfig("sonnet", null);
  expect(calls).toEqual([{ method: "session.config", params: { session: "s1", model: "sonnet", level: null } }]);
  expect(actions.error()).toBeNull();

  // Failure sets inline error for the active session and stays set across reactive flushes (selection effect must not self-wipe).
  failNext = true;
  await expect(actions.updateConfig("opus", "high")).rejects.toThrow("rejected");
  await Promise.resolve();
  expect(actions.error()).toBe("Failed to update model or level");
  // Same-session thread switch keeps the error; switching to a different session clears it.
  sel.set({ machine: "local", session: "s1", thread: "worker" });
  await Promise.resolve();
  expect(actions.error()).toBe("Failed to update model or level");
  sel.set({ machine: "local", session: "s2", thread: "main" });
  await Promise.resolve();
  expect(actions.error()).toBeNull();
  sel.set({ machine: "local", session: "s1", thread: "main" });
  await Promise.resolve();
  expect(actions.error()).toBeNull();

  // Retrying successfully on the same session clears an inline error.
  failNext = true;
  await expect(actions.updateConfig("opus", "high")).rejects.toThrow("rejected");
  expect(actions.error()).toBe("Failed to update model or level");
  await actions.updateConfig("opus", "high");
  expect(actions.error()).toBeNull();

  // Failure that settles after switching to another session must NOT leak onto the new session.
  hold = () => {};
  const inflight = actions.updateConfig("sonnet", null);
  sel.set({ machine: "local", session: "s2", thread: "main" });
  hold!();
  hold = null;
  await expect(inflight).rejects.toThrow("late failure");
  expect(actions.error()).toBeNull();

  // Offline sets inline error cleanly.
  online = false;
  await expect(actions.updateConfig("sonnet", null)).rejects.toThrow("machine offline");
  expect(actions.error()).toBe("Failed to update model or level");
});
