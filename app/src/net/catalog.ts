import { computed, effect, signal, untracked } from "nsh";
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

const NO_AGENTS: readonly AgentInfo[] = [];
const NO_WORKFLOWS: readonly Workflow[] = [];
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

/** One kind of list per machine: requests are numbered, only the newest one's answer or failure lands, and an overtaken one settles as the newer did. */
function newestRequests<T>(what: string, changed: () => void) {
  const seqs = new Map<string, number>();
  const inFlight = new Map<string, { seq: number; promise: Promise<T> }>();
  const latest = new Map<string, { seq: number; value: T }>();
  const failed = new Map<string, { seq: number; error: unknown }>();
  /** The newest request of `id` when its list last changed or may have: only a later one tells what the list is now. */
  const outdated = new Map<string, number>();
  /** The number the last `cut` of `id` took: what has a lower one was read on a connection that ended. */
  const ended = new Map<string, number>();
  const current = (id: string, seq: number) => seq > (outdated.get(id) ?? 0);
  /** Drops the kept value a change outdated, once the read after it came to nothing. */
  const unknown = (id: string) => {
    if (!outdated.delete(id) || !latest.delete(id)) return;
    console.warn(`app: the ${what} of ${id} are unknown until a read of them succeeds`);
  };
  /** Runs `work`, a change to the list of `id`; it may have happened even when `work` fails, and once its connection ended no read on that one can tell. */
  const change = async <R>(id: string, work: () => Promise<R>): Promise<R> => {
    const mark = () => outdated.set(id, seqs.get(id) ?? 0);
    const before = ended.get(id);
    mark();
    try {
      return await work();
    } finally {
      mark();
      const [cutAt, kept] = [ended.get(id), latest.get(id)];
      if (cutAt !== undefined && cutAt !== before && kept && kept.seq < cutAt) {
        latest.delete(id);
        console.warn(`app: the ${what} of ${id} are unknown, as the connection ended during a change`);
        changed();
      }
    }
  };
  /** The newest answer of `id` is a failure. */
  const broken = (id: string) => failed.has(id);
  const overtaken = (id: string, seq: number): Promise<T> | null => {
    if (inFlight.get(id)?.seq === seq) inFlight.delete(id);
    if (seqs.get(id) === seq) return null;
    changed();
    const newer = inFlight.get(id);
    if (newer) return newer.promise;
    const [value, error] = [latest.get(id), failed.get(id)];
    if (error && error.seq > seq) return Promise.reject(error.error);
    return value && value.seq > seq ? Promise.resolve(value.value) : Promise.reject(new Error("machine offline"));
  };
  /** Asks, or with `share` joins the request in flight unless the list changed since; `land` makes the kept value of an answer. */
  const run = (id: string, share: boolean, ask: () => Promise<T>, land: (reply: T, seq: number) => T): Promise<T> => {
    const existing = share ? inFlight.get(id) : undefined;
    if (existing && current(id, existing.seq)) return existing.promise;
    const seq = (seqs.get(id) ?? 0) + 1;
    seqs.set(id, seq);
    const promise = ask().then(
      (reply) => {
        const newer = overtaken(id, seq);
        if (newer) return newer;
        const value = land(reply, seq);
        latest.set(id, { seq, value });
        failed.delete(id);
        if (current(id, seq)) outdated.delete(id);
        changed();
        return value;
      },
      (error) => {
        const newer = overtaken(id, seq);
        if (newer) return newer;
        failed.set(id, { seq, error });
        if (current(id, seq)) unknown(id);
        changed();
        throw error;
      },
    );
    inFlight.set(id, { seq, promise });
    changed();
    return promise;
  };
  /** Lets no request of `id` made so far land. */
  const cut = (id: string) => {
    const seq = (seqs.get(id) ?? 0) + 1;
    seqs.set(id, seq);
    ended.set(id, seq);
    inFlight.delete(id);
    unknown(id);
  };
  return { seqs, inFlight, latest, failed, broken, change, run, cut };
}

/** `agents.list` and `workflows.list` per machine, numbered so an older reply never overwrites a newer one; `catalog` reads the `active` machine's from the same records as every other view of them. */
export function machineCatalogs(coreFor: (machineId: string | null | undefined) => Core | null, active: () => string | null) {
  const agentCatalogs = signal<ReadonlyMap<string, ReadonlyMap<string, CachedAgentCatalog>>>(new Map());
  const agentCatalogSeqs = new Map<string, number>();
  const latestListSeq = new Map<string, number>();
  const latestAgentSigs = signal<ReadonlyMap<string, ReadonlyMap<string, string>>>(new Map());
  const dropGens = new Map<string, number>();
  /** Probe and sign-in replies that applied, per machine and agent, with the last list request issued before; such list replies take their handshake fields. */
  const shook = new Map<string, Map<string, { after: number; info: AgentInfo }>>();
  const signingIn = new Map<string, number>();
  const statusTick = signal(0);
  const bumpStatus = () => untracked(() => statusTick.set(statusTick() + 1));
  const agentLists = newestRequests<Agents>("agents", bumpStatus);
  const workflowLists = newestRequests<Workflow[]>("workflows", bumpStatus);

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
    const latest = agentLists.latest.get(targetId);
    if (latest) agentLists.latest.set(targetId, { seq: latest.seq, value: { ...latest.value, agents: withCaps(latest.value.agents) } });
    bumpStatus();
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
      shook.get(targetId)!.set(agentId, { after: agentLists.seqs.get(targetId) ?? 0, info: info! });
      return res;
    });
  };

  /** `refresh` has Core look for agents again. */
  const fetchAgentsList = (targetId: string, refresh = false): Promise<Agents> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    return agentLists.run(
      targetId,
      !refresh,
      () => target.call("agents.list", refresh ? { refresh: true } : {}),
      (reply, seq) => {
        const probed = shook.get(targetId);
        const kept = (a: AgentInfo) => {
          const s = probed?.get(a.decl.id);
          return s && seq <= s.after && agentSignature(a) === agentSignature(s.info) ? handshake(a, s.info) : a;
        };
        const res = probed ? { ...reply, agents: reply.agents.map(kept) } : reply;
        syncAgentSnapshots(targetId, res.agents);
        return res;
      },
    );
  };

  const fetchWorkflowsList = (targetId: string): Promise<Workflow[]> => {
    const target = coreFor(targetId);
    if (!target) return Promise.reject(new Error("machine offline"));
    return workflowLists.run(targetId, true, () => target.call("workflows.list"), (list) => list);
  };

  const refreshCatalogs = () => {
    const targetId = active();
    const target = coreFor(targetId);
    if (!targetId || !target || !target.listed()) return;
    fetchAgentsList(targetId).catch((e) => console.error(`app: agents.list failed for ${targetId}: ${e}`));
    fetchWorkflowsList(targetId).catch((e) => console.error(`app: workflows.list failed for ${targetId}: ${e}`));
  };

  /** Forgets what a machine's connection listed, once it ends. */
  const forget = (id: string) => {
    for (const lists of [agentLists, workflowLists]) lists.cut(id);
    for (const cache of [agentLists.latest, agentLists.failed, shook]) cache.delete(id);
    bumpStatus();
  };
  /** The machines asked for a list while connected, whichever is active. */
  const connected = new Set<string>();
  effect(() => {
    statusTick();
    for (const id of new Set([...connected, ...agentLists.seqs.keys(), ...workflowLists.seqs.keys()])) {
      if (coreFor(id)?.listed()) connected.add(id);
      else if (connected.delete(id)) forget(id);
    }
  });

  let lastReady: { id: string; core: Core } | null = null;
  effect(() => {
    const targetId = active();
    const target = coreFor(targetId);
    const ready = Boolean(targetId && target && target.listed());
    if (!ready || !targetId || !target) {
      lastReady = null;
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
    for (const cache of [workflowLists.latest, workflowLists.failed]) cache.delete(id);
    forget(id);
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
    return agentLists.broken(machineId) ? null : (agentLists.latest.get(machineId)?.value.agents ?? null);
  };

  const cachedAgents = (machineId: string | null | undefined): readonly AgentInfo[] => (machineId ? (known(machineId) ?? []) : []);

  const cachedWorkflows = (machineId: string | null | undefined): readonly Workflow[] => {
    return (machineId && workflowLists.latest.get(machineId)?.value) || NO_WORKFLOWS;
  };

  /** The active machine's agents and workflows; null until this connection's `agents.list` answered. */
  const catalog = computed(
    (): Catalog | null => {
      statusTick();
      const id = active();
      const latest = id ? agentLists.latest.get(id) : undefined;
      return id && latest ? { machine: id, agents: latest.value.agents, workflows: cachedWorkflows(id) } : null;
    },
    { equals: (a, b) => a === b || (a !== null && b !== null && a.machine === b.machine && a.agents === b.agents && a.workflows === b.workflows) },
  );
  const activeWorkflows = () => {
    statusTick();
    return cachedWorkflows(active());
  };

  const agentsFailed = (machineId: string | null | undefined): boolean => {
    statusTick();
    return !!machineId && !agentLists.inFlight.has(machineId) && agentLists.broken(machineId);
  };

  /** No `agents.list` runs and the machine's agents are unknown: none answered yet, or the last one failed. */
  const agentsMissing = (machineId: string): boolean => {
    statusTick();
    return !agentLists.inFlight.has(machineId) && known(machineId) === null;
  };

  /** A picker opened (A68): reads the machine's agents and workflows again, joining reads already in flight. */
  const reread = (machineId: string): void => {
    void fetchAgentsList(machineId).catch((e) => console.error(`app: agents.list on opening a picker failed for ${machineId}: ${e}`));
    void fetchWorkflowsList(machineId).catch((e) => console.error(`app: workflows.list on opening a picker failed for ${machineId}: ${e}`));
  };

  /** No `agents.list` runs and one has answered or failed, so a press on an empty agent picker may ask again. */
  const agentsIdle = (machineId: string | null | undefined): boolean => {
    statusTick();
    return !!machineId && !agentLists.inFlight.has(machineId) && (agentLists.latest.has(machineId) || agentLists.failed.has(machineId));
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
    return !!machineId && !workflowLists.inFlight.has(machineId) && workflowLists.broken(machineId);
  };

  return {
    catalog: () => catalog(),
    agents: () => catalog()?.agents ?? NO_AGENTS,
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
    changeAgents: agentLists.change,
    fetchAgentCatalog,
    clearAgentCatalog,
    fetchWorkflows: fetchWorkflowsList,
    changeWorkflows: workflowLists.change,
    refresh: refreshCatalogs,
    drop,
  };
}
