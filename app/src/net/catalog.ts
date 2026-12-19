import { effect, signal, untracked } from "nsh";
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

/** A listed agent with the fields a handshake sets (login, caps, catalog) taken from a probe that applied later; switches, models and checks stay the list's. */
export const handshake = (listed: AgentInfo, probe: AgentInfo): AgentInfo => ({ ...listed, login: probe.login, caps: probe.caps, catalog: probe.catalog });

/** Fingerprint of an agent's declaration and installed CLI so recreated or upgraded agents invalidate cached catalogs. */
export function agentSignature(info: AgentInfo): string {
  return JSON.stringify([info.decl, info.found?.path ?? null, info.found?.version ?? null]);
}

/** Shared acceptance rule for catalog replies: returns the reply's signature when it still matches the latest agent list, else null. */
export function acceptCatalogReply(
  replyInfo: AgentInfo | undefined,
  listSeqAtStart: number,
  currentListSeq: number,
  latestSig: string | undefined,
): string | null {
  if (!replyInfo) return null;
  const sig = agentSignature(replyInfo);
  if (currentListSeq > listSeqAtStart && latestSig !== sig) return null;
  return sig;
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
  /** Probe and sign-in replies that applied, per machine and agent, with the last list request issued before; such list replies take their handshake fields. */
  const shook = new Map<string, Map<string, { after: number; info: AgentInfo }>>();
  const signingIn = new Map<string, number>();
  const statusTick = signal(0);
  const bumpStatus = () => untracked(() => statusTick.set(statusTick() + 1));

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
    let changed = false;
    const nextMachine = new Map<string, CachedAgentCatalog>();
    if (curMachine) {
      for (const [id, entry] of curMachine) {
        if (nextSigs.get(id) === entry.signature) {
          nextMachine.set(id, entry);
        } else {
          changed = true;
        }
      }
    }
    for (const a of agents) {
      if (!a.catalog) continue;
      const sig = nextSigs.get(a.decl.id)!;
      const existing = nextMachine.get(a.decl.id);
      if (!existing || existing.signature !== sig || JSON.stringify(existing.catalog) !== JSON.stringify(a.catalog)) {
        nextMachine.set(a.decl.id, { catalog: a.catalog, signature: sig });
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

  /** Puts a probe's handshake fields for one agent, at the same signature, on that agent in the machine's listed agents. */
  const syncAgentCaps = (targetId: string, info: AgentInfo, signature: string) => {
    const withCaps = (agents: readonly AgentInfo[]) => agents.map((a) => (a.decl.id === info.decl.id && agentSignature(a) === signature ? handshake(a, info) : a));
    const latest = agentLatest.get(targetId);
    if (latest) agentLatest.set(targetId, { seq: latest.seq, value: { ...latest.value, agents: withCaps(latest.value.agents) } });
    bumpStatus();
    const cur = catalog();
    if (cur?.machine === targetId) catalog.set({ ...cur, agents: withCaps(cur.agents) });
  };

  /** Reads one agent's catalog; with `login`, signs in by that method first and reads the catalog Core returns. */
  const fetchAgentCatalog = (targetId: string, agentId: string, refresh = false, login?: string): Promise<Agents> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    const key = catalogKey(targetId, agentId);
    const seq = (agentCatalogSeqs.get(key) ?? 0) + 1;
    agentCatalogSeqs.set(key, seq);
    const startListSeq = latestListSeq.get(targetId) ?? 0;
    const dropGen = dropGens.get(targetId) ?? 0;
    if (login !== undefined) {
      signingIn.set(key, (signingIn.get(key) ?? 0) + 1);
      bumpStatus();
    }
    const call =
      login !== undefined
        ? target.call("agents.login", { agent: agentId, method: login }).finally(() => {
            signingIn.set(key, signingIn.get(key)! - 1);
            if (signingIn.get(key) === 0) signingIn.delete(key);
            bumpStatus();
          })
        : target.call("agents.list", refresh ? { catalog: agentId, refresh: true } : { catalog: agentId });
    return call.then((res) => {
      if ((dropGens.get(targetId) ?? 0) !== dropGen || agentCatalogSeqs.get(key) !== seq) return res;
      const info = res.agents.find((a) => a.decl.id === agentId);
      if (!res.catalog) return res;
      const signature = acceptCatalogReply(info, startListSeq, latestListSeq.get(targetId) ?? 0, latestAgentSigs().get(targetId)?.get(agentId));
      if (!signature) return res;
      setAgentCatalog(targetId, agentId, { catalog: res.catalog, signature });
      syncAgentCaps(targetId, info!, signature);
      if (!shook.has(targetId)) shook.set(targetId, new Map());
      shook.get(targetId)!.set(agentId, { after: agentSeqs.get(targetId) ?? 0, info: info! });
      return res;
    });
  };

  const fetchAgentsList = (targetId: string, opts?: boolean | { refresh?: boolean; fresh?: boolean }): Promise<Agents> => {
    const refresh = typeof opts === "boolean" ? opts : Boolean(opts?.refresh);
    const fresh = typeof opts === "object" && Boolean(opts?.fresh);
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    if (!refresh && !fresh) {
      const existing = agentInFlight.get(targetId);
      if (existing) return existing.promise;
    }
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
    const promise = target.call("agents.list", refresh ? { refresh: true } : {}).then(
      (reply) => {
        if (agentInFlight.get(targetId)?.seq === seq) agentInFlight.delete(targetId);
        const superseded = resolveSuperseded();
        if (superseded) {
          bumpStatus();
          return superseded;
        }
        const probed = shook.get(targetId);
        const kept = (a: AgentInfo) => {
          const s = probed?.get(a.decl.id);
          return s && seq <= s.after && agentSignature(a) === agentSignature(s.info) ? handshake(a, s.info) : a;
        };
        const res = probed ? { ...reply, agents: reply.agents.map(kept) } : reply;
        agentLatest.set(targetId, { seq, value: res });
        bumpStatus();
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
        if (superseded) {
          bumpStatus();
          return superseded;
        }
        agentFailed.set(targetId, { seq, error: err });
        bumpStatus();
        throw err;
      },
    );
    agentInFlight.set(targetId, { seq, promise });
    bumpStatus();
    return promise;
  };

  /** `fresh` follows a change to the list: it does not share a request in flight, and when it fails the machine's workflows are unknown rather than the stale ones. */
  const fetchWorkflowsList = (targetId: string, fresh = false): Promise<Workflow[]> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    if (!fresh) {
      const existing = workflowInFlight.get(targetId);
      if (existing) return existing.promise;
    }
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
        if (superseded) {
          bumpStatus();
          return superseded;
        }
        workflowLatest.set(targetId, { seq, list: res });
        bumpStatus();
        if (active() === targetId) {
          const prev = catalog();
          catalog.set({ machine: targetId, agents: prev?.machine === targetId ? prev.agents : [], workflows: res });
        }
        return res;
      },
      (err) => {
        if (workflowInFlight.get(targetId)?.seq === seq) workflowInFlight.delete(targetId);
        const superseded = resolveSuperseded();
        if (superseded) {
          bumpStatus();
          return superseded;
        }
        workflowFailed.set(targetId, { seq, error: err });
        if (fresh) {
          workflowLatest.delete(targetId);
          const prev = catalog();
          if (prev?.machine === targetId) catalog.set(agentLatest.has(targetId) ? { ...prev, workflows: [] } : null);
          console.warn(`app: workflows of ${targetId} are unknown until a workflows.list succeeds`);
        }
        bumpStatus();
        throw err;
      },
    );
    workflowInFlight.set(targetId, { seq, promise });
    bumpStatus();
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
      const gone = targetId ?? lastReady?.id;
      lastReady = null;
      if (gone) {
        agentSeqs.set(gone, (agentSeqs.get(gone) ?? 0) + 1);
        agentInFlight.delete(gone);
        agentLatest.delete(gone);
        agentFailed.delete(gone);
        shook.delete(gone);
        workflowSeqs.set(gone, (workflowSeqs.get(gone) ?? 0) + 1);
        workflowInFlight.delete(gone);
        bumpStatus();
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
    for (const seqs of [agentSeqs, workflowSeqs]) seqs.set(id, (seqs.get(id) ?? 0) + 1);
    for (const cache of [agentInFlight, agentLatest, agentFailed, workflowInFlight, workflowLatest, workflowFailed, shook]) cache.delete(id);
    if (catalog()?.machine === id) catalog.set(null);
    bumpStatus();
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

  /** The last listed agents, null before one or once a later `agents.list` failed, until one succeeds (a retry in flight included). */
  const known = (machineId: string): readonly AgentInfo[] | null => {
    const latest = agentLatest.get(machineId);
    const failed = agentFailed.get(machineId);
    return !latest || (failed && failed.seq > latest.seq) ? null : latest.value.agents;
  };

  const cachedAgents = (machineId: string | null | undefined): readonly AgentInfo[] => (machineId ? (known(machineId) ?? []) : []);

  const cachedWorkflows = (machineId: string | null | undefined): readonly Workflow[] => {
    if (!machineId) return [];
    return workflowLatest.get(machineId)?.list ?? [];
  };

  const agentsFailed = (machineId: string | null | undefined): boolean => {
    statusTick();
    if (!machineId || agentInFlight.has(machineId)) return false;
    const failed = agentFailed.get(machineId);
    if (!failed) return false;
    const latest = agentLatest.get(machineId);
    return !latest || failed.seq > latest.seq;
  };

  /** No `agents.list` runs and the machine's agents are unknown: none answered yet, or the last one failed. */
  const agentsMissing = (machineId: string): boolean => {
    statusTick();
    return !agentInFlight.has(machineId) && known(machineId) === null;
  };

  /** A picker opened (A68): reads the machine's agents and workflows again, joining reads already in flight. */
  const reread = (machineId: string): void => {
    void fetchAgentsList(machineId).catch((e) => console.error(`app: agents.list on opening a picker failed for ${machineId}: ${e}`));
    void fetchWorkflowsList(machineId).catch((e) => console.error(`app: workflows.list on opening a picker failed for ${machineId}: ${e}`));
  };

  /** No `agents.list` runs and one has answered or failed, so a press on an empty agent picker may ask again. */
  const agentsIdle = (machineId: string | null | undefined): boolean => {
    statusTick();
    return !!machineId && !agentInFlight.has(machineId) && (agentLatest.has(machineId) || agentFailed.has(machineId));
  };

  /** The machine's agents from its last `agents.list` reply on this connection; null before one arrives and after a later one failed. */
  const listedAgents = (machineId: string | null | undefined): readonly AgentInfo[] | null => {
    statusTick();
    return machineId ? known(machineId) : null;
  };

  /** A sign-in of the agent on the machine is on its way. */
  const isSigningIn = (machineId: string, agentId: string): boolean => {
    statusTick();
    return signingIn.has(catalogKey(machineId, agentId));
  };

  const workflowsFailed = (machineId: string | null | undefined): boolean => {
    statusTick();
    if (!machineId || workflowInFlight.has(machineId)) return false;
    const failed = workflowFailed.get(machineId);
    if (!failed) return false;
    const latest = workflowLatest.get(machineId);
    return !latest || failed.seq > latest.seq;
  };

  return {
    catalog: () => catalog(),
    agents: activeAgents,
    workflows: activeWorkflows,
    cachedAgents,
    cachedWorkflows,
    agentsFailed,
    agentsIdle,
    reread,
    listedAgents,
    agentsMissing,
    isSigningIn,
    workflowsFailed,
    agentCatalog,
    fetchAgents: fetchAgentsList,
    fetchAgentCatalog,
    clearAgentCatalog,
    fetchWorkflows: fetchWorkflowsList,
    refresh: refreshCatalogs,
    drop,
  };
}
