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
