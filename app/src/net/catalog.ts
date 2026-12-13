import { effect, signal } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Workflow } from "../protocol/Workflow";
import type { Core } from "./core";

/** The agents and workflows of one machine, as its Core last listed them. */
export type Catalog = {
  machine: string;
  agents: readonly AgentInfo[];
  workflows: readonly Workflow[];
};

/** `agents.list` and `workflows.list` per machine, numbered so an older reply never overwrites a newer one; `catalog` holds the `active` machine's and follows it. */
export function machineCatalogs(coreFor: (machineId: string | null | undefined) => Core | null, active: () => string | null) {
  const catalog = signal<Catalog | null>(null);
  const agentSeqs = new Map<string, number>();
  const agentInFlight = new Map<string, { seq: number; promise: Promise<Agents> }>();
  const agentLatest = new Map<string, { seq: number; value: Agents }>();
  const agentFailed = new Map<string, { seq: number; error: unknown }>();
  const workflowSeqs = new Map<string, number>();
  const workflowInFlight = new Map<string, { seq: number; promise: Promise<Workflow[]> }>();
  const workflowLatest = new Map<string, { seq: number; list: Workflow[] }>();
  const workflowFailed = new Map<string, { seq: number; error: unknown }>();

  const activeAgents = () => {
    const cur = catalog();
    const id = active();
    return cur && id && cur.machine === id ? cur.agents : [];
  };
  const activeWorkflows = () => {
    const cur = catalog();
    const id = active();
    return cur && id && cur.machine === id ? cur.workflows : [];
  };

  const fetchAgentsList = (targetId: string): Promise<Agents> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    const seq = (agentSeqs.get(targetId) ?? 0) + 1;
    agentSeqs.set(targetId, seq);
    const resolveSuperseded = (): Promise<Agents> | null => {
      if (agentSeqs.get(targetId) === seq) return null;
      const newer = agentInFlight.get(targetId);
      if (newer) return newer.promise;
      const latest = agentLatest.get(targetId);
      const failed = agentFailed.get(targetId);
      if (failed && (!latest || failed.seq > latest.seq) && failed.seq > seq) {
        return Promise.reject(failed.error);
      }
      if (latest && latest.seq > seq) return Promise.resolve(latest.value);
      return Promise.reject(new Error("machine offline"));
    };
    const promise = target.call("agents.list", {}).then(
      (res) => {
        if (agentInFlight.get(targetId)?.seq === seq) agentInFlight.delete(targetId);
        const superseded = resolveSuperseded();
        if (superseded) return superseded;
        agentLatest.set(targetId, { seq, value: res });
        if (active() === targetId) {
          const prev = catalog();
          catalog.set({ machine: targetId, agents: res.agents, workflows: prev?.machine === targetId ? prev.workflows : [] });
        }
        return res;
      },
      (err) => {
        if (agentInFlight.get(targetId)?.seq === seq) agentInFlight.delete(targetId);
        const superseded = resolveSuperseded();
        if (superseded) return superseded;
        agentFailed.set(targetId, { seq, error: err });
        throw err;
      },
    );
    agentInFlight.set(targetId, { seq, promise });
    return promise;
  };

  const fetchWorkflowsList = (targetId: string): Promise<Workflow[]> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    const seq = (workflowSeqs.get(targetId) ?? 0) + 1;
    workflowSeqs.set(targetId, seq);
    const resolveSuperseded = (): Promise<Workflow[]> | null => {
      if (workflowSeqs.get(targetId) === seq) return null;
      const newer = workflowInFlight.get(targetId);
      if (newer) return newer.promise;
      const latest = workflowLatest.get(targetId);
      const failed = workflowFailed.get(targetId);
      if (failed && (!latest || failed.seq > latest.seq) && failed.seq > seq) {
        return Promise.reject(failed.error);
      }
      if (latest && latest.seq > seq) return Promise.resolve(latest.list);
      return Promise.reject(new Error("machine offline"));
    };
    const promise = target.call("workflows.list").then(
      (res) => {
        if (workflowInFlight.get(targetId)?.seq === seq) workflowInFlight.delete(targetId);
        const superseded = resolveSuperseded();
        if (superseded) return superseded;
        workflowLatest.set(targetId, { seq, list: res });
        if (active() === targetId) {
          const prev = catalog();
          catalog.set({ machine: targetId, agents: prev?.machine === targetId ? prev.agents : [], workflows: res });
        }
        return res;
      },
      (err) => {
        if (workflowInFlight.get(targetId)?.seq === seq) workflowInFlight.delete(targetId);
        const superseded = resolveSuperseded();
        if (superseded) return superseded;
        workflowFailed.set(targetId, { seq, error: err });
        throw err;
      },
    );
    workflowInFlight.set(targetId, { seq, promise });
    return promise;
  };

  const refreshCatalogs = () => {
    const targetId = active();
    const target = coreFor(targetId);
    if (!targetId || !target || !target.listed()) return;
    fetchAgentsList(targetId).catch((e) => console.error(`app: agents.list failed for ${targetId}: ${e}`));
    fetchWorkflowsList(targetId).catch((e) => console.error(`app: workflows.list failed for ${targetId}: ${e}`));
  };

  let lastReady: { id: string; core: Core } | null = null;
  effect(() => {
    const targetId = active();
    const target = coreFor(targetId);
    const ready = Boolean(targetId && target && target.listed());
    if (!ready || !targetId || !target) {
      lastReady = null;
      if (targetId) {
        agentSeqs.set(targetId, (agentSeqs.get(targetId) ?? 0) + 1);
        agentInFlight.delete(targetId);
        workflowSeqs.set(targetId, (workflowSeqs.get(targetId) ?? 0) + 1);
        workflowInFlight.delete(targetId);
      }
      return;
    }
    if (lastReady && lastReady.id === targetId && lastReady.core === target) return;
    lastReady = { id: targetId, core: target };
    refreshCatalogs();
  });

  /** Forgets a machine that left the directory. */
  const drop = (id: string) => {
    for (const cache of [agentSeqs, agentInFlight, agentLatest, agentFailed, workflowSeqs, workflowInFlight, workflowLatest, workflowFailed]) cache.delete(id);
  };

  return { catalog: () => catalog(), agents: activeAgents, workflows: activeWorkflows, fetchAgents: fetchAgentsList, fetchWorkflows: fetchWorkflowsList, refresh: refreshCatalogs, drop };
}
