import { cleanup, computed, effect, mount, setAccessibilityFocus, signal, Text, View, type ViewRef } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Composer } from "./composer/Composer";
import { agentChoices, pickAgent, pickWorkflow } from "./composer/model";
import { Flow } from "./flow/Flow";
import { CONTINUE } from "./flow/model";
import { Core, Failed, local, localDial, localMachines, type ThreadView } from "./net/core";
import { FloatPanel } from "./panel/FloatPanel";
import { type FilesTarget } from "./panel/files";
import { FilesPanel } from "./panel/FilesPanel";
import { FollowupStore, type FollowupTarget } from "./panel/followup";
import { FollowupPanel } from "./panel/FollowupPanel";
import type { AgentChange } from "./protocol/AgentChange";
import type { AgentInfo } from "./protocol/AgentInfo";
import type { Agents } from "./protocol/Agents";
import type { FollowupTurn } from "./protocol/FollowupTurn";
import type { Machine } from "./protocol/Machine";
import type { Session } from "./protocol/Session";
import type { Workflow } from "./protocol/Workflow";
import type { WorkflowSave } from "./protocol/WorkflowSave";
import { backShareId, classifyCreateError, createRequest, pickMachine, titleShareId, usedDirectories } from "./session/model";
import { NewSession, type NewSessionError } from "./session/NewSession";
import { ThreadHeader } from "./session/ThreadHeader";
import { AgentsPage } from "./settings/AgentsPage";
import { PrefsStore } from "./settings/prefs";
import { Settings } from "./settings/Settings";
import { WorkflowsPage } from "./settings/WorkflowsPage";
import { trayIcon } from "./tray/icon";
import { isSelected, selectionExists, type MachineSessions, type ThreadSelection } from "./tree/model";
import { SessionTree } from "./tree/SessionTree";
import { StatusDot } from "./ui/kit";
import { space, type } from "./ui/tokens";

const SIDEBAR = 280;
const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;
/** What starts Core on this machine. */
const START = "ely up";

type Draft = {
  machine: string | null;
  /** Machine id that owns `dir`, `agent`, `model`, `workflow`; preserved across all-offline dips so a fallback machine never inherits stale values. */
  owner: string | null;
  dir: string;
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  workflow: string | null;
  error: NewSessionError | null;
  rev: number;
};

type TitleTransition = {
  share: string | null;
  fontSize: number;
};

type NavState = {
  selection: ThreadSelection;
  share: string | null;
  fontSize: number;
  seq: number;
};

type MachineCatalog = {
  machine: string;
  agents: AgentInfo[];
  workflows: Workflow[];
};

const freshDraft = (rev: number): Draft => ({
  machine: null,
  owner: null,
  dir: "",
  goal: false,
  swarm: false,
  agent: null,
  model: null,
  workflow: null,
  error: null,
  rev,
});

let window: WindowRef | undefined;
const show = () => window?.focus();

function App() {
  const localCore = new Core(local);
  localCore.run();
  const peers = new Map<string, Core>();
  const peersVersion = signal(0);
  const directory = signal<Machine[]>([]);
  const followups = new FollowupStore();
  const prefs = new PrefsStore();
  void prefs.restore();
  const settingsOpen = signal(false);
  let settingsBtnRef: ViewRef | undefined;

  cleanup(() => {
    localCore.close();
    for (const peer of peers.values()) peer.close();
    peers.clear();
  });

  const nav = signal<NavState | null>(null);
  const selected = () => nav()?.selection ?? null;
  const view = signal<ThreadView | null>(null);
  const catalog = signal<MachineCatalog | null>(null);
  const draft = signal<Draft>(freshDraft(0));
  const creatingRev = signal<number | null>(null);
  const flying = signal<string | null>(null);
  const flowArea = signal({ width: 0, height: 0 });
  let navSeq = 0;
  let watchedMachine: string | null = null;
  const agentSeqs = new Map<string, number>();
  const agentInFlight = new Map<string, { seq: number; promise: Promise<Agents> }>();
  const agentLatest = new Map<string, { seq: number; value: Agents }>();
  const agentFailed = new Map<string, { seq: number; error: unknown }>();
  const workflowSeqs = new Map<string, number>();
  const workflowInFlight = new Map<string, { seq: number; promise: Promise<Workflow[]> }>();
  const workflowLatest = new Map<string, { seq: number; list: Workflow[] }>();
  const workflowFailed = new Map<string, { seq: number; error: unknown }>();
  let machinesSeq = 0;

  const coreFor = (machineId: string | null | undefined): Core | null => {
    if (!machineId) return null;
    if (machineId === "local") return localCore;
    return peers.get(machineId) ?? null;
  };

  /** Peer Cores follow directory membership rather than online state, preserving cached sessions and ThreadView resync across offline periods. */
  const syncPeers = (list: readonly Machine[]) => {
    const keep = new Set(list.filter((m) => m.id !== "local").map((m) => m.id));
    let changed = false;
    for (const [id, peer] of peers) {
      if (!keep.has(id)) {
        peer.close();
        peers.delete(id);
        followups.clearMachine(id);
        agentSeqs.delete(id);
        agentInFlight.delete(id);
        agentLatest.delete(id);
        agentFailed.delete(id);
        workflowSeqs.delete(id);
        workflowInFlight.delete(id);
        workflowLatest.delete(id);
        workflowFailed.delete(id);
        changed = true;
      }
    }
    for (const id of keep) {
      if (!peers.has(id)) {
        const peer = new Core(localDial(id));
        peer.run();
        peers.set(id, peer);
        changed = true;
      }
    }
    if (changed) peersVersion.set(peersVersion() + 1);
  };

  const refreshMachines = () => {
    if (!localCore.listed()) return;
    const seq = ++machinesSeq;
    localMachines().then(
      (list) => {
        if (seq !== machinesSeq) return;
        directory.set(list);
        syncPeers(list);
      },
      (e) => console.error(`app: GET /api/machines failed: ${e}`),
    );
  };

  effect(() => {
    if (!localCore.listed()) {
      ++machinesSeq;
      return;
    }
    refreshMachines();
  });

  const machines = (): MachineSessions[] => {
    peersVersion();
    const localOnline = localCore.state() === "open" && localCore.listed();
    const list = directory();
    if (!list.length) {
      if (!localOnline) return [];
      return [{ machine: { id: "local", name: "local", online: true }, sessions: localCore.sessions() }];
    }
    return list.map((m) => {
      if (m.id === "local") {
        return { machine: { ...m, online: m.online && localOnline }, sessions: localCore.sessions() };
      }
      const peer = peers.get(m.id);
      const peerOnline = localOnline && m.online && peer?.state() === "open" && peer.listed();
      return { machine: { ...m, online: peerOnline }, sessions: peer?.sessions() ?? [] };
    });
  };

  effect(() => {
    for (const entry of machines()) {
      const c = coreFor(entry.machine.id);
      if (c && c.listed()) {
        followups.pruneMachine(
          entry.machine.id,
          entry.sessions.map((s) => s.id),
        );
      }
    }
  });

  const resolvedMachine = () => pickMachine(machines(), draft().machine);
  const activeMachineId = () => selected()?.machine ?? resolvedMachine()?.id ?? null;
  const activeCore = () => coreFor(activeMachineId());
  const activeAgents = () => {
    const cur = catalog();
    const id = activeMachineId();
    return cur && id && cur.machine === id ? cur.agents : [];
  };
  const activeWorkflows = () => {
    const cur = catalog();
    const id = activeMachineId();
    return cur && id && cur.machine === id ? cur.workflows : [];
  };
  const isCreating = () => creatingRev() === draft().rev;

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
        if (activeMachineId() === targetId) {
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
        if (activeMachineId() === targetId) {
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
    const targetId = activeMachineId();
    const target = coreFor(targetId);
    if (!targetId || !target || !target.listed()) return;
    fetchAgentsList(targetId).catch((e) => console.error(`app: agents.list failed for ${targetId}: ${e}`));
    fetchWorkflowsList(targetId).catch((e) => console.error(`app: workflows.list failed for ${targetId}: ${e}`));
  };

  effect(() => {
    const targetId = activeMachineId();
    const target = coreFor(targetId);
    if (!targetId || !target || !target.listed()) {
      if (targetId) {
        agentSeqs.set(targetId, (agentSeqs.get(targetId) ?? 0) + 1);
        agentInFlight.delete(targetId);
        workflowSeqs.set(targetId, (workflowSeqs.get(targetId) ?? 0) + 1);
        workflowInFlight.delete(targetId);
      }
      return;
    }
    refreshCatalogs();
  });

  effect(() => {
    const cur = resolvedMachine()?.id ?? null;
    if (!cur) return;
    const d = draft();
    if (d.owner !== null && d.owner !== cur) {
      draft.set({ ...d, machine: cur, owner: cur, dir: "", agent: null, model: null, workflow: null, error: null });
    }
  });

  effect(() => {
    const d = draft();
    if (d.dir !== "") return;
    const id = resolvedMachine()?.id ?? null;
    const recent = usedDirectories(machines(), id)[0];
    if (recent) draft.set({ ...d, owner: id, dir: recent });
  });

  const listDirs = (path: string | null) => {
    const id = resolvedMachine()?.id;
    const core = coreFor(id);
    if (!core) return Promise.reject(new Error(`machine ${id ?? "none"} offline`));
    return core.call("dirs.list", { path });
  };

  const closeSettings = (restoreFocus: boolean) => {
    if (!settingsOpen()) return;
    settingsOpen.set(false);
    if (restoreFocus && settingsBtnRef) {
      settingsBtnRef.focus();
      setAccessibilityFocus(settingsBtnRef);
    }
  };

  const toggleSettings = () => {
    if (settingsOpen()) {
      closeSettings(true);
    } else {
      settingsOpen.set(true);
    }
  };

  const leave = () => {
    nav.set(null);
    view.set(null);
    flying.set(null);
    draft.set(freshDraft(draft().rev + 1));
    coreFor(watchedMachine)?.leave();
    watchedMachine = null;
  };

  effect(() => {
    const current = selected();
    if (!current) return;
    const target = coreFor(current.machine);
    if (!target) {
      leave();
      return;
    }
    if (target.listed() && !selectionExists(machines(), current)) leave();
  });

  effect(() => {
    const allOnline = machines().filter((m) => m.machine.online);
    const listed = localCore.listed() || allOnline.length > 0;
    const sessions = allOnline.flatMap((m) => m.sessions);
    Tray.set({
      icon: trayIcon(listed, sessions),
      tooltip: t("app.name"),
      menu: [
        { label: t("tray.open"), onSelect: show },
        { label: t("tray.quit"), role: "quit" },
      ],
      onClick: show,
    });
  });
  cleanup(() => Tray.set(null));

  const pick = (next: ThreadSelection, transition?: TitleTransition) => {
    if (isSelected(selected(), next.machine, next.session, next.thread)) return;
    const target = coreFor(next.machine);
    if (!target) return;
    if (watchedMachine && watchedMachine !== next.machine) {
      coreFor(watchedMachine)?.leave();
    }
    watchedMachine = next.machine;
    nav.set({
      selection: next,
      share: transition?.share ?? null,
      fontSize: transition?.fontSize ?? type.title.size,
      seq: ++navSeq,
    });
    view.set(target.watch(next.session, next.thread));
  };

  const pickFromTree = (next: ThreadSelection) => {
    settingsOpen.set(false);
    pick(next, {
      share: titleShareId(next.machine, next.session, next.thread),
      fontSize: next.thread === "main" ? type.body.size : type.small.size,
    });
  };

  const session = (): Session | null => {
    const current = selected();
    if (!current) return null;
    return coreFor(current.machine)?.sessions().find((s) => s.id === current.session) ?? null;
  };

  const status = () => {
    const current = selected();
    if (!current || current.thread !== "main") return null;
    return session()?.status ?? null;
  };

  const online = () => {
    const id = activeMachineId();
    if (!id) return false;
    return machines().some((m) => m.machine.id === id && m.machine.online);
  };

  const isDraft = computed(() => selected() === null);
  const showComposer = computed(() => selected() === null || selected()!.thread === "main");

  const resume = () => {
    const current = selected();
    if (!current) return;
    coreFor(current.machine)
      ?.call("session.send", { session: current.session, text: CONTINUE })
      .catch((e) => console.error(`app: sending Continue to ${current.session} failed: ${e}`));
  };

  const flow = () => {
    const current = view();
    const sel = selected();
    if (!current || !sel) return null;
    return (
      <Flow
        events={current.events}
        status={status}
        onOpen={(role) => pick({ ...sel, thread: role })}
        online={online}
        onContinue={resume}
        onOlder={() => coreFor(sel.machine)?.older(current) ?? Promise.resolve()}
        more={() => !current.complete()}
      />
    );
  };

  const createSession = async (text: string) => {
    const d = draft();
    const targetMachine = resolvedMachine();
    const targetCore = coreFor(targetMachine?.id);
    const cat = catalog();
    if (!targetMachine || !targetCore) throw new Error("no online machine");
    if (!cat || cat.machine !== targetMachine.id) throw new Error("catalog not ready for target machine");
    const pickedAgent = pickAgent(agentChoices(cat.agents), d.agent, d.model);
    const pickedWorkflow = pickWorkflow(cat.workflows, d.workflow);
    const req = createRequest({
      dir: d.dir,
      text,
      goal: d.goal,
      swarm: d.swarm,
      agent: pickedAgent?.agent ?? null,
      model: pickedAgent?.model ?? null,
      workflow: pickedWorkflow,
    });
    if (!req) throw new Error("incomplete create request");
    const reqRev = d.rev;
    creatingRev.set(reqRev);
    draft.set({ ...d, error: null });
    try {
      const { session: created, live } = await targetCore.create(req);
      if (selected() === null && draft().rev === reqRev) {
        draft.set(freshDraft(draft().rev + 1));
        if (live) {
          pick({ machine: targetMachine.id, session: created.id, thread: "main" });
        }
      }
      return created;
    } catch (e) {
      console.error(`app: session.create failed: ${e}`);
      if (draft().rev === reqRev) {
        const kind = e instanceof Failed ? e.failure.kind : null;
        const detail = e instanceof Failed ? e.failure.message : null;
        const classified = classifyCreateError(kind, detail);
        const message = classified.raw ?? t(classified.key ?? "new.error.failed");
        draft.set({ ...draft(), error: { field: classified.field, message } });
      }
      throw e;
    } finally {
      if (creatingRev() === reqRev) creatingRev.set(null);
    }
  };

  const sendMessage = (text: string) => {
    const current = selected();
    if (!current) return createSession(text);
    const target = coreFor(current.machine);
    if (!target) return Promise.reject(new Error("machine offline"));
    return target.call("session.send", { session: current.session, text });
  };

  const stopTurn = () => {
    const current = selected();
    if (!current) return Promise.reject(new Error("no session selected"));
    const target = coreFor(current.machine);
    if (!target) return Promise.reject(new Error("machine offline"));
    return target.call("session.stop", { session: current.session });
  };

  const askFollowup = (target: FollowupTarget, question: string, earlier: FollowupTurn[]) => {
    const core = coreFor(target.machine);
    if (!core) return Promise.reject(new Error("machine offline"));
    return core.call("followup.ask", { session: target.session, question, earlier });
  };

  const listFiles = (target: FilesTarget) => {
    const core = coreFor(target.machine);
    if (!core) return Promise.reject(new Error("machine offline"));
    return core.call("files.tree", { session: target.session });
  };

  const readFile = (target: FilesTarget, path: string) => {
    const core = coreFor(target.machine);
    if (!core) return Promise.reject(new Error("machine offline"));
    return core.call("files.read", { session: target.session, path });
  };

  const diffFiles = (target: FilesTarget) => {
    const core = coreFor(target.machine);
    if (!core) return Promise.reject(new Error("machine offline"));
    return core.call("files.diff", { session: target.session });
  };

  const machineOnline = (id: string | null) => {
    if (!id) return false;
    return machines().some((m) => m.machine.id === id && m.machine.online);
  };

  const listAgentsFor = (machineId: string, catalogId?: string) => {
    if (!catalogId) return fetchAgentsList(machineId);
    const core = coreFor(machineId);
    if (!core) return Promise.reject(new Error("machine offline"));
    return core.call("agents.list", { catalog: catalogId });
  };

  const updateAgentFor = (machineId: string, change: AgentChange) => {
    const core = coreFor(machineId);
    if (!core) return Promise.reject(new Error("machine offline"));
    return core.call("agents.update", change);
  };

  const saveWorkflowFor = async (machineId: string, req: WorkflowSave) => {
    const core = coreFor(machineId);
    if (!core) throw new Error("machine offline");
    await core.call("workflows.save", req);
    try {
      return { workflows: await fetchWorkflowsList(machineId) };
    } catch (e) {
      console.error(`app: workflows.list after save failed for ${machineId}: ${e}`);
      return { workflows: null, listError: e };
    }
  };

  const deleteWorkflowFor = async (machineId: string, name: string) => {
    const core = coreFor(machineId);
    if (!core) throw new Error("machine offline");
    await core.call("workflows.delete", { name });
    try {
      return { workflows: await fetchWorkflowsList(machineId) };
    } catch (e) {
      console.error(`app: workflows.list after delete failed for ${machineId}: ${e}`);
      return { workflows: null, listError: e };
    }
  };

  const switchGoal = (on: boolean) => {
    const current = selected();
    if (!current) {
      draft.set({ ...draft(), goal: on });
      return;
    }
    const target = coreFor(current.machine);
    if (!target) return Promise.reject(new Error("machine offline"));
    return target.call("session.goal", { session: current.session, on });
  };

  const notice = () => {
    const state = localCore.state();
    if (state === "unreachable") {
      return (
        <Text testID="conn" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t("conn.unreachable", { command: START })}
        </Text>
      );
    }
    if (state === "open") return null;
    return <StatusDot testID="conn" label={t(WAITING[state as keyof typeof WAITING])} variant="busy" />;
  };

  const ownerForDraft = () => resolvedMachine()?.id ?? draft().owner;

  return (
    <View testID="main" class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: SIDEBAR, padding: space(4) }}>
        <SessionTree
          machines={machines}
          selected={selected}
          onSelect={pickFromTree}
          onNew={() => {
            settingsOpen.set(false);
            const at = selected()?.machine ?? null;
            const from = session();
            leave();
            if (at && from) draft.set({ ...draft(), machine: at, owner: at, dir: from.dir });
          }}
          onSettings={toggleSettings}
          settingsOpen={settingsOpen}
          settingsRef={(r) => (settingsBtnRef = r)}
          flying={flying}
          notice={notice}
        />
      </View>
      <View testID="thread" class="flex-1" style={{ zIndex: flying() !== null ? 2 : 0 }}>
        {settingsOpen() ? (
          <Settings
            prefs={prefs}
            machines={() => machines().map((m) => m.machine)}
            onClose={() => closeSettings(true)}
            agents={(machineId) => (
              <AgentsPage
                machineId={machineId}
                online={machineOnline}
                onList={listAgentsFor}
                onUpdate={updateAgentFor}
              />
            )}
            workflows={(machineId) => (
              <WorkflowsPage
                machineId={machineId}
                online={machineOnline}
                onListWorkflows={fetchWorkflowsList}
                onListAgents={(id) => listAgentsFor(id)}
                onSave={saveWorkflowFor}
                onDelete={deleteWorkflowFor}
              />
            )}
          />
        ) : null}
        <View
          class="flex-1"
          accessibilityElementsHidden={settingsOpen()}
          importantForAccessibility={settingsOpen() ? "no-hide-descendants" : "auto"}
          style={{ display: settingsOpen() ? "none" : "flex", minHeight: 0 }}
        >
          {isDraft() ? (
            <NewSession
              machines={machines}
              machine={() => draft().machine}
              dir={() => draft().dir}
              error={() => draft().error}
              online={online}
              busy={isCreating}
              onMachine={(id) => draft.set({ ...draft(), machine: id, owner: id, dir: "", agent: null, model: null, workflow: null, error: null })}
              onDir={(dir) => draft.set({ ...draft(), owner: ownerForDraft(), dir, error: null })}
              list={listDirs}
              onRefreshMachines={refreshMachines}
            />
          ) : (
            <View class="flex-1">
              <ThreadHeader
                transitionKey={() => {
                  const cur = nav();
                  return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : "";
                }}
                shareKey={() => nav()?.share ?? null}
                originFontSize={() => nav()?.fontSize ?? type.title.size}
                title={() => {
                  const cur = selected();
                  if (!cur) return "";
                  return cur.thread === "main" ? (session()?.title ?? "") : cur.thread;
                }}
                parentTitle={() => {
                  const cur = selected();
                  if (!cur || cur.thread === "main") return null;
                  return session()?.title ?? "";
                }}
                backShareKey={() => {
                  const cur = selected();
                  return cur && cur.thread !== "main" ? backShareId(cur.machine, cur.session) : null;
                }}
                onBack={() => {
                  const cur = selected();
                  if (cur && cur.thread !== "main") {
                    pick({ ...cur, thread: "main" }, { share: backShareId(cur.machine, cur.session), fontSize: type.small.size });
                  }
                }}
                onFlying={(k) => flying.set(k)}
              />
              <View class="flex-1" style={{ position: "relative" }} onLayout={(e) => flowArea.set(e.bounds.size)}>
                {flow()}
                <FloatPanel
                  area={flowArea}
                  suspended={settingsOpen}
                  followup={() => (
                    <FollowupPanel
                      target={() => {
                        const cur = selected();
                        return cur ? { machine: cur.machine, session: cur.session } : null;
                      }}
                      store={followups}
                      online={online}
                      onAsk={askFollowup}
                    />
                  )}
                  files={() => (
                    <FilesPanel
                      target={() => {
                        const cur = selected();
                        return cur ? { machine: cur.machine, session: cur.session } : null;
                      }}
                      online={online}
                      onTree={listFiles}
                      onRead={readFile}
                      onDiff={diffFiles}
                    />
                  )}
                />
              </View>
            </View>
          )}
          {showComposer() ? (
            <Composer
              sessionKey={() => selected()?.session ?? `new:${draft().rev}`}
              locked={() => selected() !== null}
              status={status}
              goal={() => (selected() ? (session()?.goal ?? false) : draft().goal)}
              swarm={() => (selected() ? session()?.workflow != null : draft().swarm)}
              agent={() => (selected() ? (session()?.agent ?? null) : draft().agent)}
              model={() => (selected() ? (session()?.model ?? null) : draft().model)}
              workflow={() => (selected() ? (session()?.workflow ?? null) : draft().workflow)}
              agents={activeAgents}
              workflows={activeWorkflows}
              online={online}
              canSubmit={() => {
                if (selected() !== null) return true;
                const target = resolvedMachine();
                const cat = catalog();
                return online() && target !== null && cat?.machine === target.id && draft().dir.trim().length > 0 && !isCreating();
              }}
              onSend={sendMessage}
              onStop={stopTurn}
              onGoal={switchGoal}
              onSwarm={(on) => draft.set({ ...draft(), owner: ownerForDraft(), swarm: on, error: null })}
              onAgent={(a, m) => draft.set({ ...draft(), owner: ownerForDraft(), agent: a, model: m, error: null })}
              onWorkflow={(w) => draft.set({ ...draft(), owner: ownerForDraft(), workflow: w, error: null })}
              onRefresh={refreshCatalogs}
            />
          ) : null}
        </View>
      </View>
    </View>
  );
}

mount(() => {
  Application.on("reopen", show);
  return (
    <Window id="main" title={t("app.name")} closeOnPress={false} onClosePress={() => window?.hide()} ref={(w) => (window = w)}>
      <App />
    </Window>
  );
});
