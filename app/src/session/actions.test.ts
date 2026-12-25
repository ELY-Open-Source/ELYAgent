import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { Failed, type Core } from "../net/core";
import type { ThreadSelection } from "../tree/model";
import { machineCatalogs } from "../net/catalog";
import { createMachineRpc, createSessionActions, listAgentsOf } from "./actions";

test("createSessionActions sends session.config, keeps a failure on its own session across switches, and clears it on that session's next action", async () => {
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
    listedAgents: () => null,
  });

  await actions.updateConfig("sonnet", null);
  expect(calls).toEqual([{ method: "session.config", params: { session: "s1", model: "sonnet", level: null } }]);
  expect(actions.error()).toBeNull();

  // Failure sets inline error for the active session and stays set across reactive flushes (selection effect must not self-wipe).
  failNext = true;
  await expect(actions.updateConfig("opus", "high")).rejects.toThrow("rejected");
  await Promise.resolve();
  expect(actions.error()).toBe("Failed to update model or level");
  // A thread switch keeps the error; another session shows none, and coming back shows it again.
  sel.set({ machine: "local", session: "s1", thread: "worker" });
  await Promise.resolve();
  expect(actions.error()).toBe("Failed to update model or level");
  sel.set({ machine: "local", session: "s2", thread: "main" });
  await Promise.resolve();
  expect(actions.error()).toBeNull();
  sel.set({ machine: "local", session: "s1", thread: "main" });
  await Promise.resolve();
  expect(actions.error()).toBe("Failed to update model or level");

  // Retrying successfully on the same session clears an inline error.
  failNext = true;
  await expect(actions.updateConfig("opus", "high")).rejects.toThrow("rejected");
  expect(actions.error()).toBe("Failed to update model or level");
  await actions.updateConfig("opus", "high");
  expect(actions.error()).toBeNull();

  // A failure that settles after switching away lands on its own session, not the new one (T84 (3)).
  hold = () => {};
  const inflight = actions.updateConfig("sonnet", null);
  sel.set({ machine: "local", session: "s2", thread: "main" });
  hold!();
  hold = null;
  await expect(inflight).rejects.toThrow("late failure");
  expect(actions.error()).toBeNull();
  sel.set({ machine: "local", session: "s1", thread: "main" });
  expect(actions.error()).toBe("Failed to update model or level");
  sel.set({ machine: "local", session: "s2", thread: "main" });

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
    listedAgents: () => null,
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

  // Another session shows none of s1's errors; a late rejection from s1 stays on s1.
  holdNext = true;
  const inflight = actions.switchGoal(false);
  sel.set({ machine: "local", session: "s2", thread: "main" });
  await Promise.resolve();
  expect(actions.error()).toBeNull();
  rejectHeld!();
  await expect(inflight).rejects.toThrow("late goal failure");
  expect(actions.error()).toBeNull();
  sel.set({ machine: "local", session: "s1", thread: "main" });
  expect(actions.error()).toBe("Failed to update Goal");
  sel.set({ machine: "local", session: "s2", thread: "main" });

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
    listedAgents: () => null,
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
  const actions = createSessionActions({ selected: sel, coreFor: () => fakeCore, onDraftGoal: () => {}, listedAgents: () => null });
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

  // A send refused after the user moved to another session keeps its reason on its own session (T84 (3)).
  refuse = true;
  const late = actions.send("third", []).catch(() => {});
  sel.set({ machine: "local", session: "s2", thread: "main" });
  await late;
  expect(actions.error()).toBeNull();
  sel.set({ machine: "local", session: "s1", thread: "main" });
  expect(actions.error()).toBe("Failed to send: image signature does not match image/png");
});

test("a send refused because the folder is busy is marked dirBusy on its session only, until that session's next action (T129)", async () => {
  const sel = signal<ThreadSelection | null>({ machine: "local", session: "s1", thread: "main" });
  let refuse: Error | null = new Failed({ kind: "dir_busy", message: "busy" });
  const fakeCore = { call: () => (refuse ? Promise.reject(refuse) : Promise.resolve()) } as unknown as Core;
  const actions = createSessionActions({ selected: sel, coreFor: () => fakeCore, onDraftGoal: () => {}, listedAgents: () => null });
  await actions.send("go", []).catch(() => {});
  expect(actions.dirBusy()).toBe(true);
  sel.set({ machine: "local", session: "s2", thread: "main" });
  expect(actions.dirBusy()).toBe(false);
  sel.set({ machine: "local", session: "s1", thread: "main" });
  expect(actions.dirBusy()).toBe(true);
  refuse = new Failed({ kind: "io", message: "disk" });
  await actions.send("go", []).catch(() => {});
  expect(actions.dirBusy()).toBe(false);
  expect(actions.error()).toBe("Failed to send: disk");
  refuse = null;
  await actions.send("go", []);
  expect(actions.error()).toBeNull();
});

test("T207: the skills page's machine gets its agents listed when none were, once per connection, and a failed list is not asked again and again", async () => {
  const up = signal(true);
  const shown = signal<string | null>("a");
  const calls: string[] = [];
  let fail = false;
  const core = (id: string) =>
    ({
      listed: up,
      call: (method: string) => {
        if (method !== "agents.list") return Promise.resolve([]);
        calls.push(id);
        return fail ? Promise.reject(new Error("no")) : Promise.resolve({ agents: [{ decl: { id: `claude-${id}` } }], catalog: null });
      },
    }) as unknown as Core;
  const cores = new Map(["a", "b", "c"].map((id) => [id, core(id)]));
  const catalogs = machineCatalogs((id) => cores.get(id ?? "") ?? null, () => "a");
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  listAgentsOf(shown, () => up(), catalogs);
  await settle();
  expect(calls).toEqual(["a"]);
  shown.set("b");
  await settle();
  expect([calls, catalogs.listedAgents("b")?.map((a) => a.decl.id)]).toEqual([["a", "b"], ["claude-b"]]);
  shown.set("a");
  await settle();
  expect(calls).toEqual(["a", "b"]);
  fail = true;
  shown.set("c");
  await settle();
  expect(calls).toEqual(["a", "b", "c"]);
});

test("T207: enabling every model of an agent lists the agents once, after the last change", async () => {
  const calls: string[] = [];
  const core = { listed: () => true, call: (method: string) => (calls.push(method), Promise.resolve(method === "agents.list" ? { agents: [], catalog: null } : null)) } as unknown as Core;
  const rpc = createMachineRpc(() => core, machineCatalogs(() => core, () => null));
  for (let i = 0; i < 5; i++) await rpc.updateAgent("m", { op: "model", agent: "claude", model: `m${i}`, on: true }, i === 4);
  expect(calls).toEqual([...Array(5).fill("agents.update"), "agents.list"]);
});

test("T221: why a skill's switch failed goes with the machine it failed on, also when that failure comes after it left and another of its id came", async () => {
  const fails: ((e: Error) => void)[] = [];
  const machine = () => ({ listed: () => true, call: () => new Promise((_, reject) => fails.push(reject)) }) as unknown as Core;
  let core: Core | null = machine();
  const rpc = createMachineRpc(() => core, machineCatalogs(() => core, () => null));
  const flip = () => rpc.switchSkill("ely-work", { agent: "a", name: "tidy", enabled: false }).catch(() => {});
  const why = () => rpc.skillsFailure("ely-work", "a", "tidy");
  const first = flip();
  fails.shift()!(new Failed({ kind: "io", message: "disk" }));
  await first;
  expect(why()).toContain("disk");
  rpc.dropMachine("ely-wo");
  expect(why()).toContain("disk");
  rpc.dropMachine("ely-work");
  expect(why()).toBeNull();
  const late = flip();
  core = null;
  rpc.dropMachine("ely-work");
  fails.shift()!(new Failed({ kind: "io", message: "closed" }));
  await late;
  expect(why()).toBeNull();
});
