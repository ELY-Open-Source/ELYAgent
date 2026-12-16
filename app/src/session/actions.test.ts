import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { Failed, type Core } from "../net/core";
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

test("createSessionActions sends session.goal with optional replace and scopes goal_failed to the active session", async () => {
  const sel = signal<ThreadSelection | null>(null);
  const calls: { method: string; params: unknown }[] = [];
  const draftGoals: boolean[] = [];
  let failNext = false;
  let rejectHeld: (() => void) | null = null;
  let holdNext = false;
  let online = true;

  const fakeCore = {
    call: (method: string, params: unknown) => {
      calls.push({ method, params });
      if (holdNext) {
        holdNext = false;
        return new Promise<void>((_, reject) => {
          rejectHeld = () => reject(new Error("late goal failure"));
        });
      }
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("running"));
      }
      return Promise.resolve();
    },
  } as unknown as Core;

  const actions = createSessionActions({
    selected: sel,
    coreFor: () => (online ? fakeCore : null),
    onDraftGoal: (on) => draftGoals.push(on),
  });

  // Draft delegates directly to onDraftGoal without RPC.
  await actions.switchGoal(true);
  expect(draftGoals).toEqual([true]);
  expect(calls).toEqual([]);

  sel.set({ machine: "local", session: "s1", thread: "main" });
  await actions.switchGoal(true);
  await actions.switchGoal(true, true);
  await actions.switchGoal(false);
  expect(calls).toEqual([
    { method: "session.goal", params: { session: "s1", on: true } },
    { method: "session.goal", params: { session: "s1", on: true, replace: true } },
    { method: "session.goal", params: { session: "s1", on: false } },
  ]);
  expect(actions.error()).toBeNull();

  failNext = true;
  await expect(actions.switchGoal(true, true)).rejects.toThrow("running");
  await Promise.resolve();
  expect(actions.error()).toBe("Failed to update Goal");

  // Switching session clears the error; late rejection from s1 does not bleed into s2.
  holdNext = true;
  const inflight = actions.switchGoal(false);
  sel.set({ machine: "local", session: "s2", thread: "main" });
  await Promise.resolve();
  expect(actions.error()).toBeNull();
  rejectHeld!();
  await expect(inflight).rejects.toThrow("late goal failure");
  expect(actions.error()).toBeNull();

  online = false;
  await expect(actions.switchGoal(true)).rejects.toThrow("machine offline");
  expect(actions.error()).toBe("Failed to update Goal");
});

test("createSessionActions sends session.swarm, distinguishes running/worker busy error from generic failure, and scopes errors", async () => {
  const sel = signal<ThreadSelection | null>({ machine: "local", session: "s1", thread: "main" });
  const calls: { method: string; params: unknown }[] = [];
  let nextErr: Error | null = null;
  let online = true;

  const fakeCore = {
    call: (method: string, params: unknown) => {
      calls.push({ method, params });
      if (nextErr) {
        const err = nextErr;
        nextErr = null;
        return Promise.reject(err);
      }
      return Promise.resolve();
    },
  } as unknown as Core;

  const actions = createSessionActions({
    selected: sel,
    coreFor: () => (online ? fakeCore : null),
    onDraftGoal: () => {},
  });

  await actions.switchSwarm("ely");
  await actions.switchSwarm("custom");
  await actions.switchSwarm(null);
  expect(calls).toEqual([
    { method: "session.swarm", params: { session: "s1", workflow: "ely" } },
    { method: "session.swarm", params: { session: "s1", workflow: "custom" } },
    { method: "session.swarm", params: { session: "s1", workflow: null } },
  ]);
  expect(actions.error()).toBeNull();

  nextErr = new Failed({ kind: "running", message: "worker running" });
  await expect(actions.switchSwarm(null)).rejects.toThrow("worker running");
  expect(actions.error()).toBe("Cannot change Swarm while a Worker is running");

  nextErr = new Error("workflow not found");
  await expect(actions.switchSwarm("ghost")).rejects.toThrow("workflow not found");
  expect(actions.error()).toBe("Failed to update Swarm");

  await actions.switchSwarm("ely");
  expect(actions.error()).toBeNull();

  online = false;
  await expect(actions.switchSwarm(null)).rejects.toThrow("machine offline");
  expect(actions.error()).toBe("Failed to update Swarm");
});

test("a refused session.send shows Core's reason on that session, carries the attachments, and clears on the next send", async () => {
  const sel = signal<ThreadSelection | null>({ machine: "local", session: "s1", thread: "main" });
  const calls: unknown[] = [];
  let refuse = true;
  const fakeCore = {
    call: (_: string, params: unknown) => {
      calls.push(params);
      return refuse ? Promise.reject(new Failed({ kind: "bad_request", message: "image signature does not match image/png" })) : Promise.resolve();
    },
  } as unknown as Core;
  const actions = createSessionActions({ selected: sel, coreFor: () => fakeCore, onDraftGoal: () => {} });
  const attach = [{ kind: "file" as const, path: "a.rs" }];
  let thrown: unknown = null;
  await actions.send("look", attach).catch((e) => (thrown = e));
  expect(thrown instanceof Failed).toBe(true);
  expect(calls[0]).toEqual({ session: "s1", text: "look", attach });
  expect(actions.error()).toBe("Failed to send: image signature does not match image/png");
  refuse = false;
  await actions.send("again", []);
  expect(calls[1]).toEqual({ session: "s1", text: "again" });
  expect(actions.error()).toBeNull();
});
