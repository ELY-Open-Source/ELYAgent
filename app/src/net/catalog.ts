import { effect, signal } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Workflow } from "../protocol/Workflow";
import type { Core } from "./core";

/** The agents and workflows of one machine, as its Core last listed them. */
export type Catalog = {
  machine: string;
  agents: readonly AgentInfo[];
  workflows: readonly Workflow[];
};

const catalogKey = (machineId: string, agentId: string) => `${machineId}\u001f${agentId}`;

/** Fingerprint of an agent's declaration and installed CLI so recreated or upgraded agents invalidate cached catalogs. */
function agentSignature(info: AgentInfo): string {
  return JSON.stringify([info.decl, info.found?.path ?? null, info.found?.version ?? null]);
}

type CachedAgentCatalog = {
  catalog: AgentCatalog;
  signature: string;
};

/** `agents.list` and `workflows.list` per machine, numbered so an older reply never overwrites a newer one; `catalog` holds the `active` machine's and follows it. */
export function machineCatalogs(coreFor: (machineId: string | null | undefined) => Core | null, active: () => string | null) {
  const catalog = signal<Catalog | null>(null);
  const agentCatalogs = signal<ReadonlyMap<string, ReadonlyMap<string, CachedAgentCatalog>>>(new Map());
  const agentSeqs = new Map<string, number>();
  const agentInFlight = new Map<string, { seq: number; promise: Promise<Agents> }>();
  const agentLatest = new Map<string, { seq: number; value: Agents }>();
  const agentFailed = new Map<string, { seq: number; error: unknown }>();
  const agentCatalogSeqs = new Map<string, number>();
  const latestListSeq = new Map<string, number>();
  const latestAgentSigs = signal<ReadonlyMap<string, ReadonlyMap<string, string>>>(new Map());
  const dropGens = new Map<string, number>();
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

  const bumpCatalogSeq = (targetId: string, agentId: string) => {
    const key = catalogKey(targetId, agentId);
    agentCatalogSeqs.set(key, (agentCatalogSeqs.get(key) ?? 0) + 1);
  };

  const syncAgentSnapshots = (targetId: string, agents: readonly AgentInfo[]) => {
    const nextSigs = new Map<string, string>();
    for (const a of agents) nextSigs.set(a.decl.id, agentSignature(a));
    const nextAllSigs = new Map(latestAgentSigs());
    nextAllSigs.set(targetId, nextSigs);
    latestAgentSigs.set(nextAllSigs);
    latestListSeq.set(targetId, (latestListSeq.get(targetId) ?? 0) + 1);

    const curMachine = agentCatalogs().get(targetId);
    if (!curMachine || curMachine.size === 0) return;
    let changed = false;
    const nextMachine = new Map<string, CachedAgentCatalog>();
    for (const [id, entry] of curMachine) {
      if (nextSigs.get(id) === entry.signature) {
        nextMachine.set(id, entry);
      } else {
        changed = true;
      }
    }
    if (!changed) return;
    const next = new Map(agentCatalogs());
    if (nextMachine.size > 0) next.set(targetId, nextMachine);
    else next.delete(targetId);
    agentCatalogs.set(next);
  };

  const setAgentCatalog = (targetId: string, agentId: string, value: CachedAgentCatalog) => {
    const next = new Map(agentCatalogs());
    const nextMachine = new Map(next.get(targetId) ?? []);
    nextMachine.set(agentId, value);
    next.set(targetId, nextMachine);
    agentCatalogs.set(next);
  };

  const clearAgentCatalog = (targetId: string, agentId: string) => {
    bumpCatalogSeq(targetId, agentId);
    const sigs = latestAgentSigs().get(targetId);
    if (sigs?.has(agentId)) {
      const nextAll = new Map(latestAgentSigs());
      const nextSigs = new Map(sigs);
      nextSigs.delete(agentId);
      nextAll.set(targetId, nextSigs);
      latestAgentSigs.set(nextAll);
      latestListSeq.set(targetId, (latestListSeq.get(targetId) ?? 0) + 1);
    }
    const curMachine = agentCatalogs().get(targetId);
    if (!curMachine || !curMachine.has(agentId)) return;
    const next = new Map(agentCatalogs());
    const nextMachine = new Map(curMachine);
    nextMachine.delete(agentId);
    if (nextMachine.size > 0) next.set(targetId, nextMachine);
    else next.delete(targetId);
    agentCatalogs.set(next);
  };

  const fetchAgentCatalog = (targetId: string, agentId: string): Promise<Agents> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    const key = catalogKey(targetId, agentId);
    const seq = (agentCatalogSeqs.get(key) ?? 0) + 1;
    agentCatalogSeqs.set(key, seq);
    const startListSeq = latestListSeq.get(targetId) ?? 0;
    const dropGen = dropGens.get(targetId) ?? 0;
    return target.call("agents.list", { catalog: agentId }).then((res) => {
      if ((dropGens.get(targetId) ?? 0) !== dropGen || agentCatalogSeqs.get(key) !== seq) return res;
      const info = res.agents.find((a) => a.decl.id === agentId);
      if (!info || !res.catalog) return res;
      const signature = agentSignature(info);
      if ((latestListSeq.get(targetId) ?? 0) > startListSeq && latestAgentSigs().get(targetId)?.get(agentId) !== signature) {
        return res;
      }
      setAgentCatalog(targetId, agentId, { catalog: res.catalog, signature });
      return res;
    });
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
        syncAgentSnapshots(targetId, res.agents);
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
    dropGens.set(id, (dropGens.get(id) ?? 0) + 1);
    latestListSeq.delete(id);
    if (latestAgentSigs().has(id)) {
      const nextSigs = new Map(latestAgentSigs());
      nextSigs.delete(id);
      latestAgentSigs.set(nextSigs);
    }
    for (const cache of [agentSeqs, agentInFlight, agentLatest, agentFailed, workflowSeqs, workflowInFlight, workflowLatest, workflowFailed]) cache.delete(id);
    if (agentCatalogs().has(id)) {
      const next = new Map(agentCatalogs());
      next.delete(id);
      agentCatalogs.set(next);
    }
  };

  const agentCatalog = (machineId: string | null | undefined, agentId: string | null | undefined): AgentCatalog | null => {
    if (!machineId || !agentId) return null;
    const entry = agentCatalogs().get(machineId)?.get(agentId);
    if (!entry) return null;
    const sigs = latestAgentSigs().get(machineId);
    if (sigs && sigs.get(agentId) !== entry.signature) return null;
    return entry.catalog;
  };

  return {
    catalog: () => catalog(),
    agents: activeAgents,
    workflows: activeWorkflows,
    agentCatalog,
    fetchAgents: fetchAgentsList,
    fetchAgentCatalog,
    clearAgentCatalog,
    fetchWorkflows: fetchWorkflowsList,
    refresh: refreshCatalogs,
    drop,
  };
}
