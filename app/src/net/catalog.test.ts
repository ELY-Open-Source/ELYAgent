import { signal } from "nsh";
import { expect, test } from "nsh/test";
import type { Core } from "./core";
import { machineCatalogs } from "./catalog";

test("machineCatalogs does not refetch when unrelated signals re-trigger active without changing machine", async () => {
  const listed = signal(true);
  const heartbeat = signal(0);
  let agentCalls = 0;
  let workflowCalls = 0;
  const fakeCore = {
    listed: () => listed(),
    call: (method: string) => {
      if (method === "agents.list") {
        agentCalls += 1;
        return Promise.resolve({ agents: [], catalog: null });
      }
      if (method === "workflows.list") {
        workflowCalls += 1;
        return Promise.resolve([]);
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;

  machineCatalogs(
    (id) => (id === "local" ? fakeCore : null),
    () => {
      heartbeat();
      return "local";
    },
  );

  await Promise.resolve();
  expect(agentCalls).toBe(1);
  expect(workflowCalls).toBe(1);

  heartbeat.set(1);
  heartbeat.set(2);
  heartbeat.set(3);
  await Promise.resolve();
  expect(agentCalls).toBe(1);
  expect(workflowCalls).toBe(1);

  listed.set(false);
  await Promise.resolve();
  listed.set(true);
  await Promise.resolve();
  expect(agentCalls).toBe(2);
  expect(workflowCalls).toBe(2);
});

test("machineCatalogs caches fetched AgentCatalog per machine/agent, ignores stale replies, and prunes on remove or drop", async () => {
  const listed = signal(true);
  let resolveSlow: ((v: { agents: { decl: { id: string } }[]; catalog: { models: []; current: string; levels: { id: string; name: string }[] } }) => void) | null = null;
  let catalogCalls = 0;
  let agentIds = ["claude", "custom"];
  const fakeCore = {
    listed: () => listed(),
    call: (method: string, params?: { catalog?: string }) => {
      if (method === "agents.list" && params?.catalog) {
        catalogCalls += 1;
        if (params.catalog === "slow") {
          return new Promise((r) => {
            resolveSlow = r as typeof resolveSlow;
          });
        }
        return Promise.resolve({
          agents: agentIds.map((id) => ({ decl: { id } })),
          catalog: {
            models: [{ id: "opus", name: "Opus" }],
            current: "opus",
            levels: [
              { id: "low", name: "Low" },
              { id: "high", name: "High" },
            ],
          },
        });
      }
      if (method === "agents.list") {
        return Promise.resolve({ agents: agentIds.map((id) => ({ decl: { id } })), catalog: null });
      }
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;

  const store = machineCatalogs(
    (id) => (id === "local" ? fakeCore : null),
    () => "local",
  );
  await Promise.resolve();
  // Auto-refresh never probes individual agent catalogs.
  expect(catalogCalls).toBe(0);
  expect(store.agentCatalog("local", "claude")).toBeNull();

  await store.fetchAgentCatalog("local", "claude");
  await store.fetchAgentCatalog("local", "custom");
  expect(store.agentCatalog("local", "claude")?.levels.map((l) => l.id)).toEqual(["low", "high"]);
  expect(store.agentCatalog("local", "custom")?.current).toBe("opus");

  // Explicit clear drops removed agent immediately.
  store.clearAgentCatalog("local", "custom");
  expect(store.agentCatalog("local", "custom")).toBeNull();
  expect(store.agentCatalog("local", "claude")?.current).toBe("opus");

  // Disappearing from agents.list prunes cached catalog too.
  agentIds = [];
  await store.fetchAgents("local");
  expect(store.agentCatalog("local", "claude")).toBeNull();

  // Stale catalog reply arriving after drop must not repopulate cache.
  agentIds = ["slow"];
  const pending = store.fetchAgentCatalog("local", "slow");
  store.drop("local");
  resolveSlow!({ agents: [{ decl: { id: "slow" } }], catalog: { models: [], current: "m1", levels: [{ id: "high", name: "High" }] } });
  await pending;
  expect(store.agentCatalog("local", "slow")).toBeNull();
});

test("in-flight catalog probe for deleted or replaced agent never resurrects stale levels or wipes newer cached agents", async () => {
  const listed = signal(true);
  type FakeAgent = { decl: { id: string; command: string[] }; found: { path: string; version: { Ok: string } } };
  const mk = (id: string, cmd: string): FakeAgent => ({
    decl: { id, command: [cmd] },
    found: { path: `/bin/${cmd}`, version: { Ok: "1.0" } },
  });
  let currentAgents: FakeAgent[] = [mk("a", "a-v1")];
  let resolveSlowA: ((v: { agents: FakeAgent[]; catalog: { models: []; current: string; levels: { id: string; name: string }[] } }) => void) | null = null;

  const fakeCore = {
    listed: () => listed(),
    call: (method: string, params?: { catalog?: string }) => {
      if (method === "agents.list" && params?.catalog === "a") {
        const snapshot = [...currentAgents];
        return new Promise((r) => {
          resolveSlowA = r as typeof resolveSlowA;
        }).then((v) => v ?? { agents: snapshot, catalog: null });
      }
      if (method === "agents.list" && params?.catalog === "b") {
        return Promise.resolve({
          agents: [...currentAgents],
          catalog: { models: [], current: "mb", levels: [{ id: "medium", name: "Medium" }] },
        });
      }
      if (method === "agents.list") return Promise.resolve({ agents: [...currentAgents], catalog: null });
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;

  const store = machineCatalogs(
    (id) => (id === "local" ? fakeCore : null),
    () => "local",
  );
  await Promise.resolve();

  // Start probing A, then delete A & add B externally, refresh list, and cache B.
  const staleA = store.fetchAgentCatalog("local", "a");
  currentAgents = [mk("b", "b-v1")];
  await store.fetchAgents("local");
  await store.fetchAgentCatalog("local", "b");
  expect(store.agentCatalog("local", "b")?.levels.map((l) => l.id)).toEqual(["medium"]);

  // Releasing stale A must neither resurrect A nor wipe B.
  resolveSlowA!({
    agents: [mk("a", "a-v1")],
    catalog: { models: [], current: "ma", levels: [{ id: "high", name: "High" }] },
  });
  await staleA;
  expect(store.agentCatalog("local", "a")).toBeNull();
  expect(store.agentCatalog("local", "b")?.levels.map((l) => l.id)).toEqual(["medium"]);

  // Recreating B with the same id and model name but a different command invalidates B's cached catalog.
  currentAgents = [mk("b", "b-v2")];
  await store.fetchAgents("local");
  expect(store.agentCatalog("local", "b")).toBeNull();

  // In-flight probe of A(v1) finishing after A was recreated as A(v2) is also discarded.
  currentAgents = [mk("a", "a-v1")];
  await store.fetchAgents("local");
  const probeV1 = store.fetchAgentCatalog("local", "a");
  currentAgents = [mk("a", "a-v2")];
  await store.fetchAgents("local");
  resolveSlowA!({
    agents: [mk("a", "a-v1")],
    catalog: { models: [], current: "ma", levels: [{ id: "high", name: "High" }] },
  });
  await probeV1;
  expect(store.agentCatalog("local", "a")).toBeNull();
});

test("in-place CLI upgrade v1->v2 keeps concurrent v2 probe after v2 rescan, drops stale v1 probe, and gates reads by current signature", async () => {
  const listed = signal(true);
  type FakeAgent = { decl: { id: string; command: string[] }; found: { path: string; version: { Ok: string } } };
  const mk = (ver: string): FakeAgent => ({
    decl: { id: "claude", command: ["claude"] },
    found: { path: "/bin/claude", version: { Ok: ver } },
  });
  let listVer = "1.0";
  let resolveProbe:
    | ((v: { agents: FakeAgent[]; catalog: { models: { id: string; name: string }[]; current: string; levels: { id: string; name: string }[] } }) => void)
    | null = null;

  const fakeCore = {
    listed: () => listed(),
    call: (method: string, params?: { catalog?: string }) => {
      if (method === "agents.list" && params?.catalog === "claude") {
        return new Promise((r) => {
          resolveProbe = r as typeof resolveProbe;
        });
      }
      if (method === "agents.list") return Promise.resolve({ agents: [mk(listVer)], catalog: null });
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;

  const store = machineCatalogs(
    (id) => (id === "local" ? fakeCore : null),
    () => "local",
  );
  await Promise.resolve();
  expect(store.agentCatalog("local", "claude")).toBeNull();

  // CLI upgraded in place to 2.0: Load models starts, then Rescan resolves first with 2.0, then Load models resolves with 2.0.
  const v2Probe = store.fetchAgentCatalog("local", "claude");
  listVer = "2.0";
  await store.fetchAgents("local");
  resolveProbe!({
    agents: [mk("2.0")],
    catalog: { models: [{ id: "opus", name: "Opus" }], current: "opus", levels: [{ id: "high", name: "High" }] },
  });
  await v2Probe;
  expect(store.agentCatalog("local", "claude")?.levels.map((l) => l.id)).toEqual(["high"]);

  // Opposite order: list upgrades to 3.0 while an older 2.0 probe is in flight; stale 2.0 probe must NOT populate cache.
  const staleProbe = store.fetchAgentCatalog("local", "claude");
  listVer = "3.0";
  await store.fetchAgents("local");
  expect(store.agentCatalog("local", "claude")).toBeNull();
  resolveProbe!({
    agents: [mk("2.0")],
    catalog: { models: [{ id: "opus", name: "Opus" }], current: "opus", levels: [{ id: "low", name: "Low" }] },
  });
  await staleProbe;
  expect(store.agentCatalog("local", "claude")).toBeNull();

  // Probe returns 4.0 while list has not refreshed from 3.0: read side hides mismatched 4.0 until list catches up to 4.0.
  const aheadProbe = store.fetchAgentCatalog("local", "claude");
  resolveProbe!({
    agents: [mk("4.0")],
    catalog: { models: [{ id: "opus", name: "Opus" }], current: "opus", levels: [{ id: "max", name: "Max" }] },
  });
  await aheadProbe;
  expect(store.agentCatalog("local", "claude")).toBeNull();

  listVer = "4.0";
  await store.fetchAgents("local");
  expect(store.agentCatalog("local", "claude")?.levels.map((l) => l.id)).toEqual(["max"]);
});

test("machineCatalogs forwards refresh flags and exposes cached agents and workflows for instant page seeding", async () => {
  const listed = signal(true);
  const calls: Array<{ catalog?: string; refresh?: boolean }> = [];
  const fakeCore = {
    listed: () => listed(),
    call: (method: string, params?: { catalog?: string; refresh?: boolean }) => {
      if (method === "agents.list") {
        calls.push({ ...(params ?? {}) });
        return Promise.resolve({
          agents: [{ decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] }, found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } } }],
          catalog: params?.catalog ? { models: [{ id: "opus", name: "Opus" }], current: "opus", levels: [] } : null,
        });
      }
      if (method === "workflows.list") {
        return Promise.resolve([{ name: "ely", roles: [], prompt: "", default: true, builtin: true }]);
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;

  const store = machineCatalogs(
    (id) => (id === "local" ? fakeCore : null),
    () => "local",
  );
  await Promise.resolve();
  expect(calls).toEqual([{}]);
  expect(store.cachedAgents("local").map((a) => a.decl.id)).toEqual(["claude"]);
  expect(store.cachedWorkflows("local").map((w) => w.name)).toEqual(["ely"]);

  await store.fetchAgents("local", true);
  await store.fetchAgentCatalog("local", "claude", false);
  await store.fetchAgentCatalog("local", "claude", true);
  expect(calls).toEqual([{}, { refresh: true }, { catalog: "claude" }, { catalog: "claude", refresh: true }]);
});

test("fetchAgents and fetchWorkflows dedup in-flight calls and derive failed state without refetching loaded 0-enabled lists", async () => {
  const listed = signal(true);
  let agentCalls = 0;
  let wfCalls = 0;
  let settleAgents: ((ok: boolean) => void) | null = null;
  let settleWfs: ((ok: boolean) => void) | null = null;

  const fakeCore = {
    listed: () => listed(),
    call: (method: string) => {
      if (method === "agents.list") {
        agentCalls += 1;
        return new Promise((resolve, reject) => {
          settleAgents = (ok) => (ok ? resolve({ agents: [], catalog: null }) : reject(new Error("boom-agents")));
        });
      }
      if (method === "workflows.list") {
        wfCalls += 1;
        return new Promise((resolve, reject) => {
          settleWfs = (ok) => (ok ? resolve([]) : reject(new Error("boom-wfs")));
        });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;

  const store = machineCatalogs(
    (id) => (id === "local" ? fakeCore : null),
    () => "local",
  );
  // Initial effect kicked off 1 in-flight request each; failed flags must be false while in-flight.
  expect(agentCalls).toBe(1);
  expect(wfCalls).toBe(1);
  expect(store.agentsFailed("local")).toBe(false);
  expect(store.workflowsFailed("local")).toBe(false);
  expect(store.agentsIdle("local")).toBe(false);

  // Concurrent non-refresh calls dedup onto the same in-flight promise.
  const aDup = store.fetchAgents("local").catch(() => null);
  const wDup = store.fetchWorkflows("local").catch(() => null);
  expect(agentCalls).toBe(1);
  expect(wfCalls).toBe(1);

  // Failing the initial fetch flips derived failed state to true.
  settleAgents!(false);
  settleWfs!(false);
  await Promise.all([aDup, wDup]);
  expect(store.agentsFailed("local")).toBe(true);
  expect(store.workflowsFailed("local")).toBe(true);
  expect(store.agentsIdle("local")).toBe(true);

  // Starting a recovery fetch clears failed immediately while in-flight, and a duplicate click reuses it.
  const aRetry = store.fetchAgents("local");
  const aRetryDup = store.fetchAgents("local");
  const wRetry = store.fetchWorkflows("local");
  expect(agentCalls).toBe(2);
  expect(wfCalls).toBe(2);
  expect(store.agentsFailed("local")).toBe(false);
  expect(store.workflowsFailed("local")).toBe(false);

  expect(store.agentsIdle("local")).toBe(false);

  // Resolving with empty lists (e.g. 0 enabled agents) keeps failed === false; the empty agent picker may still ask again (T133 T28①).
  settleAgents!(true);
  settleWfs!(true);
  await Promise.all([aRetry, aRetryDup, wRetry]);
  expect(store.agentsIdle("local")).toBe(true);
  expect(store.agentsFailed("local")).toBe(false);
  expect(store.workflowsFailed("local")).toBe(false);

  // After a change a fetch starts a new RPC even while one sent before it is in flight.
  const p1 = store.fetchAgents("local");
  const firstSettle = settleAgents!;
  await store.changeAgents("local", async () => {});
  const p2 = store.fetchAgents("local");
  expect(agentCalls).toBe(4);
  firstSettle(true);
  settleAgents!(true);
  await Promise.all([p1, p2]);

  // T133 T28① (A68): opening a picker reads both lists again, joining reads already in flight.
  store.reread("local");
  store.reread("local");
  expect([agentCalls, wfCalls]).toEqual([5, 3]);
  settleAgents!(true);
  settleWfs!(true);
  await new Promise((done) => setTimeout(done, 0));
  store.reread("local");
  expect([agentCalls, wfCalls]).toEqual([6, 4]);
  settleAgents!(true);
  settleWfs!(true);
});

test("a catalog probe's caps reach the listed agent with the same signature", async () => {
  let caps: { fork: boolean } | undefined;
  const agent = { decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] }, found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } } };
  const fakeCore = {
    listed: () => true,
    call: (method: string, params?: { catalog?: string }) => {
      if (method === "agents.list") return Promise.resolve({ agents: [{ ...agent, caps }], catalog: params?.catalog ? { models: [], current: null, levels: [] } : null });
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
  await Promise.resolve();
  await Promise.resolve();
  expect(store.agents()[0]?.caps).toBe(undefined);
  caps = { fork: false };
  await store.fetchAgentCatalog("local", "claude");
  expect(store.agents()[0]?.caps).toEqual({ fork: false });
  expect(store.cachedAgents("local")[0]?.caps).toEqual({ fork: false });
});

test("a sign-in reply updates the listed agent's login, and the machine's listed agents are unknown until a reply on the current connection", async () => {
  let login = true;
  const listed = signal(true);
  const agent = { decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] }, found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } } };
  const fakeCore = {
    listed: () => listed(),
    call: (method: string) => {
      if (method === "agents.list") return Promise.resolve({ agents: [{ ...agent, login }], catalog: null });
      if (method === "agents.login") return Promise.resolve({ agents: [{ ...agent, login: false }], catalog: { models: [], current: null, levels: [] } });
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
  await Promise.resolve();
  await Promise.resolve();
  expect(store.listedAgents("local")?.[0]?.login).toBe(true);
  await store.fetchAgentCatalog("local", "claude", true, "web");
  expect(store.listedAgents("local")?.[0]?.login).toBe(false);
  listed.set(false);
  expect(store.listedAgents("local")).toBe(null);
  login = false;
  listed.set(true);
  expect(store.listedAgents("local")).toBe(null);
  await Promise.resolve();
  await Promise.resolve();
  expect(store.listedAgents("local")?.[0]?.login).toBe(false);
});

test("T135 T90③: the machine's listed agents are forgotten when it drops while it is the active one and the active machine becomes none", async () => {
  const listed = signal(true);
  const active = signal<string | null>("local");
  let login = true;
  const agent = { decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] }, found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } } };
  let answer: (() => void) | null = null;
  const fakeCore = {
    listed: () => listed(),
    call: (method: string) => {
      if (method === "agents.list") {
        const value = { agents: [{ ...agent, login }], catalog: null };
        return answer === null ? Promise.resolve(value) : new Promise((done) => (answer = () => done(value)));
      }
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => active());
  await Promise.resolve();
  await Promise.resolve();
  expect(store.listedAgents("local")?.[0]?.login).toBe(true);
  active.set(null);
  listed.set(false);
  login = false;
  answer = () => {};
  listed.set(true);
  active.set("local");
  expect(store.listedAgents("local")).toBe(null);
  answer!();
  await Promise.resolve();
  await Promise.resolve();
  expect(store.listedAgents("local")?.[0]?.login).toBe(false);
});

test("T135 T90④: a list reply sent before a sign-in answered does not put the login back", async () => {
  const agent = { decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] }, found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } } };
  let calls = 0;
  let late!: () => void;
  const fakeCore = {
    listed: () => true,
    call: (method: string) => {
      if (method === "agents.list") {
        calls += 1;
        const value = { agents: [{ ...agent, login: true }], catalog: null };
        return calls === 1 ? Promise.resolve(value) : new Promise((done) => (late = () => done(value)));
      }
      if (method === "agents.login") return Promise.resolve({ agents: [{ ...agent, login: false }], catalog: { models: [], current: null, levels: [] } });
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
  await Promise.resolve();
  await Promise.resolve();
  const old = store.fetchAgents("local", true);
  await store.fetchAgentCatalog("local", "claude", true, "web");
  expect(store.listedAgents("local")?.[0]?.login).toBe(false);
  late();
  const got = await old;
  expect(got.agents[0]?.login).toBe(false);
  expect(store.listedAgents("local")?.[0]?.login).toBe(false);
});

test("T135 R2 sign-in: a list reply sent before a sign-in answered keeps the signed-in agent and takes the rest, so another agent's change still lands; a sign-in on its way is told", async () => {
  const one = { decl: { id: "a", name: "A", detect: "a", command: ["a"] }, found: { id: "a", path: "/bin/a", version: { Ok: "1.0" } }, enabled: { on: true } };
  const two = { decl: { id: "b", name: "B", detect: "b", command: ["b"] }, found: { id: "b", path: "/bin/b", version: { Ok: "1.0" } }, enabled: { on: true } };
  let calls = 0;
  let late!: () => void;
  let signed!: () => void;
  const fakeCore = {
    listed: () => true,
    call: (method: string) => {
      if (method === "agents.list") {
        calls += 1;
        if (calls === 1) return Promise.resolve({ agents: [{ ...one, login: true }, { ...two, login: false }], catalog: null });
        const value = { agents: [{ ...one, login: true }, { ...two, login: false, enabled: { on: false } }], catalog: null };
        return new Promise((done) => (late = () => done(value)));
      }
      if (method === "agents.login") return new Promise((done) => (signed = () => done({ agents: [{ ...one, login: false }], catalog: { models: [], current: null, levels: [] } })));
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
  await Promise.resolve();
  await Promise.resolve();
  const login = store.fetchAgentCatalog("local", "a", true, "web");
  expect(store.isSigningIn("local", "a")).toBe(true);
  const fresh = store.fetchAgents("local", true);
  signed();
  await login;
  expect(store.isSigningIn("local", "a")).toBe(false);
  late();
  await fresh;
  const listed = store.listedAgents("local")!;
  expect(listed.find((x) => x.decl.id === "a")?.login).toBe(false);
  expect(listed.find((x) => x.decl.id === "b")?.enabled.on).toBe(false);
});

test("T135 R3 handshake: a probe or sign-in sets login, caps and catalog of the same agent while a list sent before keeps its switch, in either landing order", async () => {
  const one = { decl: { id: "a", name: "A", detect: "a", command: ["a"] }, found: { id: "a", path: "/bin/a", version: { Ok: "1.0" } } };
  for (const signIn of [true, false]) {
    for (const probeFirst of [true, false]) {
      let calls = 0;
      let list!: () => void;
      let probe!: () => void;
      const fakeCore = {
        listed: () => true,
        call: (method: string) => {
          if (method === "workflows.list") return Promise.resolve([]);
          const shook = { agents: [{ ...one, login: false, enabled: { on: true }, caps: { auth: [], fork: true } }], catalog: { models: [], current: null, levels: [] } };
          if (method === "agents.login") return new Promise((done) => (probe = () => done(shook)));
          if (method === "agents.list" && calls++ === 0) return Promise.resolve({ agents: [{ ...one, login: true, enabled: { on: true } }], catalog: null });
          if (method === "agents.list" && calls === 2 && !signIn) return new Promise((done) => (probe = () => done(shook)));
          return new Promise((done) => (list = () => done({ agents: [{ ...one, login: true, enabled: { on: false } }], catalog: null })));
        },
      } as unknown as Core;
      const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
      await Promise.resolve();
      await Promise.resolve();
      const shaking = store.fetchAgentCatalog("local", "a", true, signIn ? "web" : undefined);
      const fresh = store.fetchAgents("local", true);
      if (probeFirst) {
        probe();
        await shaking;
        list();
        await fresh;
      } else {
        list();
        await fresh;
        probe();
        await shaking;
      }
      const a = store.listedAgents("local")!.find((x) => x.decl.id === "a")!;
      const label = `${signIn ? "sign-in" : "probe"} ${probeFirst ? "first" : "last"}`;
      if (a.enabled.on !== false || a.login !== false || a.caps?.fork !== true) throw new Error(`${label}: ${JSON.stringify(a)}`);
    }
  }
});

test("T139a T124①: a failed agents.list hides the cached agents until a later list succeeds, in flight included", async () => {
  let settle: ((ok: boolean) => void) | null = null;
  const fakeCore = {
    listed: () => true,
    call: (method: string) => {
      if (method === "agents.list") return new Promise((resolve, reject) => (settle = (ok) => (ok ? resolve({ agents: [{ decl: { id: "claude" } }], catalog: null }) : reject(new Error("boom")))));
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
  settle!(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(store.cachedAgents("local").map((a) => a.decl.id)).toEqual(["claude"]);
  const failed = store.fetchAgents("local", true).catch(() => null);
  settle!(false);
  await failed;
  expect(store.cachedAgents("local")).toEqual([]);
  const retry = store.fetchAgents("local", true);
  expect(store.cachedAgents("local")).toEqual([]);
  settle!(true);
  await retry;
  expect(store.cachedAgents("local").map((a) => a.decl.id)).toEqual(["claude"]);
});

test("T139a T129①②: the listed agents stay unknown from a failed agents.list until one succeeds, the retry in flight included, and a machine dropped and back with the same id may be asked again", async () => {
  let settle: ((ok: boolean) => void) | null = null;
  const fakeCore = {
    listed: () => true,
    call: (method: string) => {
      if (method === "agents.list") return new Promise((resolve, reject) => (settle = (ok) => (ok ? resolve({ agents: [{ decl: { id: "claude" } }], catalog: null }) : reject(new Error("boom")))));
      if (method === "workflows.list") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "m" ? fakeCore : null), () => "local");
  expect(store.agentsMissing("m")).toBe(true);
  const first = store.fetchAgents("m");
  expect(store.agentsMissing("m")).toBe(false);
  settle!(true);
  await first;
  expect([store.listedAgents("m")?.map((a) => a.decl.id), store.agentsMissing("m")]).toEqual([["claude"], false]);
  const failed = store.fetchAgents("m", true).catch(() => null);
  settle!(false);
  await failed;
  expect([store.listedAgents("m"), store.agentsMissing("m")]).toEqual([null, true]);
  const retry = store.fetchAgents("m", true);
  expect([store.listedAgents("m"), store.agentsMissing("m")]).toEqual([null, false]);
  settle!(true);
  await retry;
  expect(store.listedAgents("m")?.map((a) => a.decl.id)).toEqual(["claude"]);
  store.drop("m");
  expect([store.listedAgents("m"), store.agentsMissing("m")]).toEqual([null, true]);
});

test("T208: a machine that is not the active one forgets its agents when its connection ends, so nothing of the old connection shows after it is back (I54)", async () => {
  const listed = signal(true);
  let calls = 0;
  const core = (up: () => boolean) =>
    ({
      listed: up,
      call: (method: string) => {
        if (method === "agents.list") calls += 1;
        return Promise.resolve(method === "agents.list" ? { agents: [{ decl: { id: "claude" } }], catalog: null } : []);
      },
    }) as unknown as Core;
  const cores: Record<string, Core> = { a: core(() => true), b: core(listed) };
  const store = machineCatalogs((id) => (id ? (cores[id] ?? null) : null), () => "a");
  await store.fetchAgents("b");
  await Promise.resolve();
  expect([store.listedAgents("a")?.length, store.listedAgents("b")?.length]).toEqual([1, 1]);
  const before = calls;
  listed.set(false);
  expect([store.listedAgents("a")?.length, store.listedAgents("b"), store.cachedAgents("b")]).toEqual([1, null, []]);
  listed.set(true);
  expect([store.listedAgents("b"), store.agentsMissing("b"), calls]).toEqual([null, true, before]);
});

test("T212: after a reconnect whose agents.list is slow or fails, the draft and the input card know no agent of the earlier connection, though its workflows came", async () => {
  const listed = signal(true);
  let settle: ((ok: boolean) => void) | null = null;
  const fakeCore = {
    listed: () => listed(),
    call: (method: string) =>
      method === "agents.list" ? new Promise((done, fail) => (settle = (ok) => (ok ? done({ agents: [{ decl: { id: "claude" } }], catalog: null }) : fail(new Error("boom"))))) : Promise.resolve([{ name: "ely" }]),
  } as unknown as Core;
  const store = machineCatalogs((id) => (id === "local" ? fakeCore : null), () => "local");
  const land = () => new Promise((done) => setTimeout(done, 0));
  const seen = () => [store.catalog()?.agents.length ?? null, store.agents().length, store.listedAgents("local")?.length ?? null, store.workflows().length];
  settle!(true);
  await land();
  expect(seen()).toEqual([1, 1, 1, 1]);
  listed.set(false);
  expect(seen()).toEqual([null, 0, null, 1]);
  listed.set(true);
  await land();
  expect(seen()).toEqual([null, 0, null, 1]);
  settle!(false);
  await land();
  expect(seen()).toEqual([null, 0, null, 1]);
});
