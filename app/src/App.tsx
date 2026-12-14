import {
  batch,
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  mount,
  platform,
  reduceMotion,
  setAccessibilityFocus,
  signal,
  View,
  type ViewRef,
} from "nsh";
import { Application, isAvailable as desktopAvailable, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { WINDOW_BAR_H, WindowBar } from "./chrome/WindowBar";
import { caret, Composer, createComposerState } from "./composer/Composer";
import { cachedLevelsFor } from "./composer/model";
import { Flow } from "./flow/Flow";
import { CONTINUE } from "./flow/model";
import { MobileOnboarding } from "./mobile/MobileOnboarding";
import { MobileShell } from "./mobile/MobileShell";
import { WorkerStrip } from "./mobile/WorkerStrip";
import { machineCatalogs } from "./net/catalog";
import type { ThreadView } from "./net/core";
import { connectMachines } from "./net/machines";
import { connectMobileMachines } from "./net/mobile";
import { FloatPanel } from "./panel/FloatPanel";
import { type FilesTarget } from "./panel/files";
import { FilesPanel } from "./panel/FilesPanel";
import { FollowupStore, type FollowupTarget } from "./panel/followup";
import { FollowupPanel } from "./panel/FollowupPanel";
import type { AgentChange } from "./protocol/AgentChange";
import type { FollowupTurn } from "./protocol/FollowupTurn";
import type { Link } from "./protocol/Link";
import type { LinkChoice } from "./protocol/LinkChoice";
import type { Session } from "./protocol/Session";
import type { WorkflowSave } from "./protocol/WorkflowSave";
import { createSessionActions } from "./session/actions";
import { newDraft } from "./session/draft";
import { DeleteDialog, type DeleteTarget } from "./session/DeleteDialog";
import { backShareId, folderName, titleShareId } from "./session/model";
import { NewSession } from "./session/NewSession";
import { ThreadHeader } from "./session/ThreadHeader";
import { AgentsPage } from "./settings/AgentsPage";
import { ConnectionPage } from "./settings/ConnectionPage";
import { PrefsStore } from "./settings/prefs";
import { hairline } from "./settings/controls";
import { createSettingsNav, SETTINGS_SHARE, SettingsPane, SettingsSidebar, type SettingsTab } from "./settings/Settings";
import { WorkflowsPage } from "./settings/WorkflowsPage";
import { trayIcon } from "./tray/icon";
import { isSelected, selectionExists, type ThreadSelection } from "./tree/model";
import { renderConnNotice } from "./tree/Notice";
import { SessionTree } from "./tree/SessionTree";
import { space, type } from "./ui/tokens";

const SIDEBAR = 280;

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

let window: WindowRef | undefined;
const show = () => window?.focus();

function App() {
  const desktop = platform.desktop;
  const followups = new FollowupStore();
  const composerState = createComposerState();
  const prefs = new PrefsStore();
  void prefs.restore();
  let settingsBtnRef: ViewRef | undefined;
  const settings = createSettingsNav({ onEscape: () => closeSettings(true) });

  const nav = signal<NavState | null>(null);
  const mainNav = signal<NavState | null>(null);
  const selected = () => nav()?.selection ?? null;
  const view = signal<ThreadView | null>(null);
  const mainView = signal<ThreadView | null>(null);
  const flying = signal<string | null>(null);
  const flowArea = signal({ width: 0, height: 0 });
  const detailOpen = signal(false);
  const settingsPageOpen = signal(false);
  const onboardingReady = signal(desktop);
  const onboarding = signal(false);
  const onboardingRevealing = signal(false);
  const deleteTarget = signal<DeleteTarget | null>(null);
  const shellOpacity = createAnimatedValue(1);
  let navSeq = 0;
  let watchedMachine: string | null = null;

  const onDropMachine = (id: string) => {
    followups.clearMachine(id);
    catalogs.drop(id);
    composerState.prunePrefix(`${id}:`);
  };
  const desktopConn = desktop ? connectMachines(onDropMachine) : null;
  const mobileConn = desktop ? null : connectMobileMachines(onDropMachine);
  const coreFor = desktopConn ? desktopConn.coreFor : mobileConn!.coreFor;
  const machines = desktopConn ? desktopConn.machines : mobileConn!.machines;
  const refreshMachines = desktopConn ? desktopConn.refresh : () => mobileConn!.refresh(true);

  if (!desktop && mobileConn) {
    effect(() => {
      if (onboardingReady() || !mobileConn.restored()) return;
      batch(() => {
        onboardingReady.set(true);
        if (mobileConn.saved() === null) onboarding.set(true);
      });
    });
  }

  const revealMobileShell = () => {
    shellOpacity.set(reduceMotion() ? 0 : 1);
    onboardingRevealing.set(true);
  };

  const finishOnboarding = () => {
    batch(() => {
      onboarding.set(false);
      onboardingRevealing.set(false);
    });
    if (reduceMotion()) {
      shellOpacity.set(0);
      void shellOpacity.timing(1, { duration: 75 });
    } else {
      shellOpacity.set(1);
    }
  };

  const draft = newDraft(machines, () => selected() === null);
  const activeMachineId = computed(() => selected()?.machine ?? draft.machine()?.id ?? null);
  const catalogs = machineCatalogs(coreFor, activeMachineId);
  const input = caret();

  effect(() => {
    for (const entry of machines()) {
      const c = coreFor(entry.machine.id);
      if (c && c.listed()) {
        const liveIds = entry.sessions.map((s) => s.id);
        followups.pruneMachine(entry.machine.id, liveIds);
        const live = new Set(liveIds.map((s) => `${entry.machine.id}:${s}`));
        composerState.prunePrefix(`${entry.machine.id}:`, live);
      }
    }
  });

  const listDirs = (path: string | null) => {
    const id = draft.machine()?.id;
    const core = coreFor(id);
    if (!core) return Promise.reject(new Error(`machine ${id ?? "none"} offline`));
    return core.call("dirs.list", { path });
  };

  const closeSettings = (restoreFocus: boolean, immediate = false) => {
    settingsPageOpen.set(false);
    settings.close(
      restoreFocus
        ? () => {
            if (settingsBtnRef) {
              settingsBtnRef.focus();
              setAccessibilityFocus(settingsBtnRef);
            }
          }
        : undefined,
      immediate,
    );
  };

  const openConnectionSettings = () => {
    if (settings.wanted()) {
      settings.select("connection");
    } else {
      settings.show("connection");
    }
    if (!desktop) settingsPageOpen.set(true);
  };

  const toggleSettings = () => {
    if (settings.wanted()) {
      closeSettings(true);
    } else {
      settingsPageOpen.set(false);
      settings.show();
    }
  };

  const leave = (keepDetailOpen = false) => {
    nav.set(null);
    mainNav.set(null);
    view.set(null);
    mainView.set(null);
    flying.set(null);
    draft.reset();
    composerState.prunePrefix("new:");
    coreFor(watchedMachine)?.leave();
    watchedMachine = null;
    if (!desktop && !keepDetailOpen) detailOpen.set(false);
  };

  effect(() => {
    if (!desktop && mobileConn && (mobileConn.revoked() || mobileConn.expired()) && detailOpen()) {
      leave();
      return;
    }
    const current = selected();
    if (!current) return;
    const target = coreFor(current.machine);
    if (!target) {
      leave();
      return;
    }
    if (target.listed() && !selectionExists(machines(), current)) leave();
  });

  if (desktop && desktopConn && desktopAvailable) {
    effect(() => {
      const allOnline = machines().filter((m) => m.machine.online);
      const listed = desktopConn.local.listed() || allOnline.length > 0;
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
  }

  const pick = (next: ThreadSelection, transition?: TitleTransition) => {
    if (isSelected(selected(), next.machine, next.session, next.thread)) return;
    const target = coreFor(next.machine);
    if (!target) return;
    if (watchedMachine && watchedMachine !== next.machine) {
      coreFor(watchedMachine)?.leave();
    }
    watchedMachine = next.machine;
    const nextNav: NavState = {
      selection: next,
      share: transition?.share ?? null,
      fontSize: transition?.fontSize ?? type.title.size,
      seq: ++navSeq,
    };
    const nextView = target.watch(next.session, next.thread);
    nav.set(nextNav);
    view.set(nextView);
    if (next.thread === "main") {
      const prevMain = mainNav();
      if (!prevMain || prevMain.selection.machine !== next.machine || prevMain.selection.session !== next.session) {
        mainNav.set(nextNav);
      }
      mainView.set(nextView);
    }
  };

  const pickFromTree = (next: ThreadSelection) => {
    batch(() => {
      closeSettings(false);
      pick(next, {
        share: titleShareId(next.machine, next.session, next.thread),
        fontSize: next.thread === "main" ? type.body.size : type.small.size,
      });
      if (!desktop) detailOpen.set(true);
    });
  };

  const startNewSession = (at: { machine: string; dir: string } | null) => {
    batch(() => {
      closeSettings(false);
      const open = selected();
      const dir = session()?.dir;
      const from = at ?? (open && dir ? { machine: open.machine, dir } : null);
      leave(!desktop);
      if (from) draft.seed(from.machine, from.dir);
      if (!desktop) detailOpen.set(true);
    });
    input.focus();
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
  const isWorker = computed(() => {
    const cur = selected();
    return cur !== null && cur.thread !== "main";
  });
  const showComposer = computed(() => selected() === null || selected()!.thread === "main");

  const canContinue = () => {
    const current = selected();
    if (!current || !online()) return false;
    const key = `${current.machine}:${current.session}`;
    return !composerState.pendingConfig().has(key) && !composerState.pendingGoal().has(key);
  };

  const resume = () => {
    const current = selected();
    if (!current || !canContinue()) return;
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
        canContinue={canContinue}
        onContinue={resume}
        onOlder={() => coreFor(sel.machine)?.older(current) ?? Promise.resolve()}
        more={() => !current.complete()}
      />
    );
  };

  const mobileMainFlow = () => {
    const current = mainView();
    const sel = selected();
    if (!current || !sel) return null;
    return (
      <Flow
        events={current.events}
        status={() => session()?.status ?? null}
        onOpen={(role) => pick({ ...sel, thread: role })}
        online={online}
        canContinue={canContinue}
        onContinue={resume}
        onOlder={() => coreFor(sel.machine)?.older(current) ?? Promise.resolve()}
        more={() => !current.complete()}
      />
    );
  };

  const mobileWorkerFlow = () => {
    const current = view();
    const sel = selected();
    if (!current || !sel || sel.thread === "main") return null;
    return (
      <Flow
        events={current.events}
        status={() => null}
        onOpen={() => {}}
        online={online}
        onContinue={resume}
        onOlder={() => coreFor(sel.machine)?.older(current) ?? Promise.resolve()}
        more={() => !current.complete()}
      />
    );
  };

  const createSession = async (text: string) => {
    const created = await draft.create(
      text,
      catalogs.catalog(),
      (machine, req) => {
        const core = coreFor(machine);
        return core ? core.create(req) : Promise.reject(new Error(`machine ${machine} offline`));
      },
      catalogs.agentCatalog,
    );
    if (created.current && created.live) pick({ machine: created.machine, session: created.session.id, thread: "main" });
    return created.session;
  };

  const deleteSession = async (target: DeleteTarget) => {
    const core = coreFor(target.machine);
    if (!core) throw new Error("machine offline");
    await core.call("session.delete", { session: target.session.id });
    const cur = selected();
    if (cur && cur.machine === target.machine && cur.session === target.session.id) leave();
  };

  const sendMessage = (text: string) => {
    const current = selected();
    if (!current) return createSession(text);
    actions.clearError(`${current.machine}:${current.session}`);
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

  // Desktop polls local Core for Tailscale expiry; mobile manages its remote hub link directly.
  const localOnline = () => Boolean(desktopConn && desktopConn.local.state() === "open" && desktopConn.local.listed());
  const tailscaleExpired = signal(false);
  let linkSeq = 0;
  let linkTimer: ReturnType<typeof setInterval> | null = null;
  const clearLinkTimer = () => {
    if (linkTimer !== null) {
      clearInterval(linkTimer);
      linkTimer = null;
    }
  };
  const applyLinkStatus = (st: Link) => {
    const expired = st.via?.via === "tailscale" && st.expired;
    if (tailscaleExpired() !== expired) {
      tailscaleExpired.set(expired);
      refreshMachines();
    }
  };
  const syncLinkStatus = (st: Link) => {
    ++linkSeq;
    if (localOnline()) applyLinkStatus(st);
  };
  if (desktop && desktopConn) {
    const checkLink = () => {
      if (!localOnline()) return;
      const seq = ++linkSeq;
      void desktopConn.local
        .call("link.get")
        .then((st) => {
          if (seq === linkSeq && localOnline()) applyLinkStatus(st);
        })
        .catch((e) => console.warn(`app: link.get failed: ${e}`));
    };
    effect(() => {
      clearLinkTimer();
      if (!localOnline()) {
        ++linkSeq;
        tailscaleExpired.set(false);
        return;
      }
      checkLink();
      linkTimer = setInterval(checkLink, 30_000);
    });
    cleanup(clearLinkTimer);
  }
  const connOnline = () => (desktop ? localOnline() : true);
  const getLink = () => (desktopConn ? desktopConn.local.call("link.get") : mobileConn!.getLink());
  const setLink = (choice: LinkChoice) => (desktopConn ? desktopConn.local.call("link.set", choice) : mobileConn!.setLink(choice));

  const listAgentsFor = (machineId: string, catalogId?: string, refresh = false) => {
    if (!catalogId) return catalogs.fetchAgents(machineId, refresh);
    return catalogs.fetchAgentCatalog(machineId, catalogId, refresh);
  };

  const updateAgentFor = async (machineId: string, change: AgentChange) => {
    const core = coreFor(machineId);
    if (!core) throw new Error("machine offline");
    await core.call("agents.update", change);
    if (change.op === "remove") catalogs.clearAgentCatalog(machineId, change.id);
    try {
      return await catalogs.fetchAgents(machineId, { fresh: true });
    } catch (e) {
      console.error(`app: agents.list after update failed for ${machineId}: ${e}`);
      return undefined;
    }
  };

  const saveWorkflowFor = async (machineId: string, req: WorkflowSave) => {
    const core = coreFor(machineId);
    if (!core) throw new Error("machine offline");
    await core.call("workflows.save", req);
    try {
      return { workflows: await catalogs.fetchWorkflows(machineId, true) };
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
      return { workflows: await catalogs.fetchWorkflows(machineId, true) };
    } catch (e) {
      console.error(`app: workflows.list after delete failed for ${machineId}: ${e}`);
      return { workflows: null, listError: e };
    }
  };

  const actions = createSessionActions({
    selected,
    coreFor,
    onDraftGoal: (on) => draft.goal(on),
  });

  const notice = () =>
    !desktop && mobileConn
      ? renderConnNotice({ desktop: false, state: mobileConn.connState(), onOpenConnection: openConnectionSettings })
      : renderConnNotice({
          desktop: true,
          state: desktopConn!.local.state(),
          tailscaleExpired: tailscaleExpired(),
          onOpenConnection: openConnectionSettings,
        });

  const handleDetailBack = () => {
    const cur = selected();
    if (desktop && cur && cur.thread !== "main") {
      pick({ ...cur, thread: "main" }, { share: backShareId(cur.machine, cur.session), fontSize: type.small.size });
      return;
    }
    if (!desktop) leave();
  };

  const handleWorkerBack = () => {
    const cur = selected();
    if (cur && cur.thread !== "main") pick({ ...cur, thread: "main" });
  };

  const renderMainHeader = (onBack: () => void) => (
    <ThreadHeader
      transitionKey={() => {
        const cur = mainNav();
        return cur ? `${cur.selection.machine}:${cur.selection.session}:main:${cur.seq}` : `new:${draft.current().rev}`;
      }}
      draft={isDraft}
      shareKey={() => mainNav()?.share ?? null}
      originFontSize={() => mainNav()?.fontSize ?? type.title.size}
      title={() => (selected() ? (session()?.title ?? "") : t("session.new"))}
      folder={() => (selected() && session() ? folderName(session()!.dir) : null)}
      parentTitle={() => null}
      backShareKey={() => null}
      showBack={() => true}
      focusOnMount
      onBack={onBack}
      onFlying={(k) => flying.set(k)}
    />
  );

  const renderWorkerHeader = (onBack: () => void) => (
    <ThreadHeader
      transitionKey={() => {
        const cur = nav();
        return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : "worker:none";
      }}
      draft={() => false}
      shareKey={() => nav()?.share ?? null}
      originFontSize={() => nav()?.fontSize ?? type.small.size}
      title={() => selected()?.thread ?? ""}
      folder={() => null}
      parentTitle={() => session()?.title ?? ""}
      backShareKey={() => null}
      showBack={() => false}
      focusOnMount
      onBack={onBack}
      onFlying={(k) => flying.set(k)}
    />
  );

  const renderHeader = (onBack: () => void) => (
    <ThreadHeader
      transitionKey={() => {
        const cur = nav();
        return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : `new:${draft.current().rev}`;
      }}
      draft={isDraft}
      shareKey={() => nav()?.share ?? null}
      originFontSize={() => nav()?.fontSize ?? type.title.size}
      title={() => {
        const cur = selected();
        if (!cur) return t("session.new");
        return cur.thread === "main" ? (session()?.title ?? "") : cur.thread;
      }}
      folder={() => {
        const dir = selected()?.thread === "main" ? session()?.dir : undefined;
        return dir ? folderName(dir) : null;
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
      onBack={onBack}
      onFlying={(k) => flying.set(k)}
    />
  );

  const renderFollowup = () => (
    <FollowupPanel
      target={() => {
        const cur = selected();
        return cur ? { machine: cur.machine, session: cur.session } : null;
      }}
      store={followups}
      online={online}
      onAsk={askFollowup}
    />
  );

  const renderFiles = () => (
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
  );

  const renderComposer = (compact?: () => boolean) => (
    <Composer
      sessionKey={() => {
        const cur = selected();
        return cur ? `${cur.machine}:${cur.session}` : `new:${draft.current().rev}`;
      }}
      state={composerState}
      compact={compact}
      locked={() => selected() !== null}
      status={() => (selected() ? (session()?.status ?? null) : null)}
      retrying={() => Boolean(selected() && session()?.retrying)}
      goal={() => (selected() ? (session()?.goal ?? false) : draft.current().goal)}
      swarm={() => (selected() ? session()?.workflow != null : draft.current().swarm)}
      agent={() => (selected() ? (session()?.agent ?? null) : draft.current().agent)}
      model={() => (selected() ? (session()?.model ?? null) : draft.current().model)}
      level={(agent, model) => (selected() ? (session()?.level ?? null) : draft.levelFor(agent ?? null, model ?? null))}
      levels={(agent, model) => cachedLevelsFor(catalogs.agentCatalog(activeMachineId(), agent), model)}
      workflow={() => (selected() ? (session()?.workflow ?? null) : draft.current().workflow)}
      agents={catalogs.agents}
      workflows={catalogs.workflows}
      online={online}
      canSubmit={() => selected() !== null || draft.ready(catalogs.catalog())}
      onSend={sendMessage}
      onStop={stopTurn}
      onGoal={actions.switchGoal}
      onConfig={actions.updateConfig}
      onSwarm={(swarm) => draft.edit({ swarm })}
      onAgent={(agent, model) => draft.edit({ agent, model })}
      onLevel={(level, levelAgent, levelModel) => draft.edit({ level, levelAgent, levelModel })}
      onWorkflow={(workflow) => draft.edit({ workflow })}
      onRefreshAgents={() => {
        const id = activeMachineId();
        if (id && catalogs.agentsFailed(id)) void catalogs.fetchAgents(id).catch((e) => console.error(`app: agents.list recovery failed for ${id}: ${e}`));
      }}
      canRecoverAgents={() => catalogs.agentsFailed(activeMachineId())}
      onRefreshWorkflows={() => {
        const id = activeMachineId();
        if (id && catalogs.workflowsFailed(id)) void catalogs.fetchWorkflows(id).catch((e) => console.error(`app: workflows.list recovery failed for ${id}: ${e}`));
      }}
      canRecoverWorkflows={() => catalogs.workflowsFailed(activeMachineId())}
      lead={() =>
        isDraft() ? (
          <NewSession
            machines={machines}
            machine={() => draft.current().machine}
            dir={() => draft.current().dir}
            online={online}
            busy={draft.busy}
            onMachine={draft.choose}
            onDir={(dir) => draft.edit({ dir })}
            list={listDirs}
            onRefreshMachines={refreshMachines}
          />
        ) : null
      }
      error={() => (isDraft() ? draft.current().error : actions.error())}
      inputRef={input.ref}
    />
  );

  const renderConnection = () => (
    <ConnectionPage
      online={connOnline}
      onGet={getLink}
      onSet={setLink}
      onLinked={() => (mobileConn ? mobileConn.refresh(false) : refreshMachines())}
      onStatus={desktop ? syncLinkStatus : undefined}
    />
  );

  const renderAgents = (machineId: () => string | null) => (
    <AgentsPage
      machineId={machineId}
      online={machineOnline}
      onList={listAgentsFor}
      onUpdate={updateAgentFor}
      initialAgents={catalogs.cachedAgents}
      initialCatalog={catalogs.agentCatalog}
    />
  );

  const renderWorkflows = (machineId: () => string | null) => (
    <WorkflowsPage
      machineId={machineId}
      online={machineOnline}
      onListWorkflows={catalogs.fetchWorkflows}
      onListAgents={(id) => listAgentsFor(id)}
      initialWorkflows={catalogs.cachedWorkflows}
      initialAgents={catalogs.cachedAgents}
      onSave={saveWorkflowFor}
      onDelete={deleteWorkflowFor}
    />
  );

  const renderWorkerBar = () => (
    <WorkerStrip
      machine={() => selected()?.machine ?? null}
      session={() => selected()?.session ?? null}
      workers={() => session()?.workers ?? []}
      activeWorker={() => (isWorker() ? selected()!.thread : null)}
      online={online}
      onOpen={(role, shareKey) => {
        const cur = selected();
        if (cur) pick({ ...cur, thread: role }, { share: shareKey, fontSize: type.small.size });
      }}
    />
  );

  const renderSessionTree = (settingsRevealed?: () => boolean) => (
    <SessionTree
      machines={machines}
      selected={selected}
      onSelect={pickFromTree}
      onNew={startNewSession}
      onDelete={desktop ? (target) => deleteTarget.set(target) : undefined}
      onSettings={toggleSettings}
      settingsOpen={settings.wanted}
      settingsRevealed={settingsRevealed}
      settingsRef={(r) => (settingsBtnRef = r)}
      settingsShare={SETTINGS_SHARE}
      settingsScale={settings.returnScale}
      deferFocus={settings.deferFocus}
      chromeOpacity={settings.treeOpacity}
      flying={flying}
      notice={notice}
    />
  );

  if (!desktop) {
    return (
      <View class="flex-1 bg-background" style={{ position: "relative" }}>
        {!onboardingReady() ? (
          <View testID="mobile-boot" class="flex-1 bg-background" />
        ) : (
          <>
            {!onboarding() || onboardingRevealing() ? (
              <View
                class="flex-1"
                accessibilityElementsHidden={onboarding()}
                importantForAccessibility={onboarding() ? "no-hide-descendants" : "auto"}
                style={{ flex: 1, minHeight: 0, opacity: shellOpacity, pointerEvents: onboarding() ? "none" : "auto" }}
              >
                <MobileShell
                  detailOpen={detailOpen}
                  isDraft={isDraft}
                  isWorker={isWorker}
                  workerHasShare={() => Boolean(nav()?.share)}
                  showComposer={() => true}
                  flying={flying}
                  settings={settings}
                  settingsPageOpen={settingsPageOpen}
                  onDetailBack={handleDetailBack}
                  onWorkerBack={handleWorkerBack}
                  onSettingsClose={(fromSwipe) => closeSettings(true, Boolean(fromSwipe))}
                  onSettingsPageOpen={(tab: SettingsTab) => {
                    batch(() => {
                      settings.select(tab);
                      settingsPageOpen.set(true);
                    });
                  }}
                  onSettingsPageBack={() => settingsPageOpen.set(false)}
                  list={({ settingsRevealed }) => renderSessionTree(settingsRevealed)}
                  header={({ onBack }) => renderMainHeader(onBack)}
                  workerBar={renderWorkerBar}
                  flow={mobileMainFlow}
                  composer={({ compact }) => renderComposer(compact)}
                  workerHeader={({ onBack }) => renderWorkerHeader(onBack)}
                  workerFlow={mobileWorkerFlow}
                  followup={renderFollowup}
                  files={renderFiles}
                  settingsDir={({ pageShare, pageReturnScale, returningTab, onOpenPage }) => (
                    <SettingsSidebar
                      active={() => settings.wanted() && !settingsPageOpen()}
                      covered={() => settings.wanted() && settingsPageOpen()}
                      tab={settings.tab}
                      onSelect={onOpenPage}
                      onClose={() => closeSettings(true)}
                      chromeOpacity={settings.navOpacity}
                      titleScale={settings.titleScale}
                      showSelection={false}
                      pageShare={pageShare}
                      pageReturnScale={pageReturnScale}
                      returningTab={returningTab}
                    />
                  )}
                  settingsPage={({ onBack, titleShare, titleScale, contentOpacity }) => (
                    <SettingsPane
                      prefs={prefs}
                      machines={() => machines().map((m) => m.machine)}
                      tab={settings.tab}
                      onBack={onBack}
                      titleShare={titleShare}
                      titleScale={titleScale}
                      contentOpacity={contentOpacity}
                      connection={renderConnection}
                      agents={renderAgents}
                      workflows={renderWorkflows}
                    />
                  )}
                />
              </View>
            ) : null}
            {onboarding() ? (
              <MobileOnboarding
                onGet={getLink}
                onSet={setLink}
                onLinked={() => mobileConn!.refresh(false)}
                onRevealing={revealMobileShell}
                onDone={finishOnboarding}
              />
            ) : null}
          </>
        )}
      </View>
    );
  }

  return (
    <View class="flex-1 bg-background">
      <WindowBar onClose={() => window?.hide()} />
      <View testID="main" class="flex-1 flex-row bg-background" style={{ minHeight: 0 }}>
      <View
        testID="sidebar"
        style={{
          width: SIDEBAR,
          paddingHorizontal: space(2),
          paddingVertical: space(4),
          borderRightWidth: 1,
          borderRightColor: hairline(),
        }}
      >
        <View class="flex-1" style={{ position: "relative", minHeight: 0 }}>
          <View
            accessibilityElementsHidden={settings.open()}
            importantForAccessibility={settings.open() ? "no-hide-descendants" : "auto"}
            style={
              settings.treeParked()
                ? { display: "none" }
                : settings.open()
                  ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
                  : { flex: 1, minHeight: 0, zIndex: 1 }
            }
          >
            {renderSessionTree()}
          </View>
          {settings.navMounted() ? (
            <View
              accessibilityElementsHidden={!settings.wanted()}
              importantForAccessibility={!settings.wanted() ? "no-hide-descendants" : "auto"}
              style={
                settings.open()
                  ? { flex: 1, minHeight: 0, zIndex: 2, ...(settings.wanted() ? null : { pointerEvents: "none" }) }
                  : { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
              }
            >
              <SettingsSidebar
                active={settings.wanted}
                tab={settings.tab}
                onSelect={settings.select}
                onClose={() => closeSettings(true)}
                chromeOpacity={settings.navOpacity}
                titleScale={settings.titleScale}
              />
            </View>
          ) : null}
        </View>
      </View>
      <View testID="thread" class="flex-1" style={{ position: "relative", zIndex: flying() !== null ? 2 : 0 }}>
        {settings.navMounted() ? (
          <View
            accessibilityElementsHidden={!settings.wanted()}
            importantForAccessibility={!settings.wanted() ? "no-hide-descendants" : "auto"}
            style={
              settings.open()
                ? { flex: 1, minHeight: 0, zIndex: 2, ...(settings.wanted() ? null : { pointerEvents: "none" }) }
                : { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
            }
          >
            <SettingsPane
              prefs={prefs}
              machines={() => machines().map((m) => m.machine)}
              tab={settings.tab}
              paneOpacity={settings.navOpacity}
              connection={renderConnection}
              agents={renderAgents}
              workflows={renderWorkflows}
            />
          </View>
        ) : null}
        <View
          class="flex-1"
          accessibilityElementsHidden={settings.wanted()}
          importantForAccessibility={settings.wanted() ? "no-hide-descendants" : "auto"}
          style={
            settings.treeParked()
              ? { display: "none" }
              : settings.open()
                ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none", opacity: settings.treeOpacity }
                : { flex: 1, minHeight: 0, zIndex: 1, opacity: settings.treeOpacity, ...(settings.wanted() ? { pointerEvents: "none" } : null) }
          }
        >
          <View testID="thread-stage" class="flex-1" style={{ position: "relative", minHeight: 0 }} onLayout={(e) => flowArea.set(e.bounds.size)}>
            {renderHeader(handleDetailBack)}
            <View class="flex-1" style={{ minHeight: 0 }}>
              {flow()}
            </View>
            {isDraft() ? null : <FloatPanel area={flowArea} followup={renderFollowup} files={renderFiles} />}
          </View>
          {showComposer() ? renderComposer() : null}
        </View>
      </View>
      </View>
      <DeleteDialog target={deleteTarget} online={machineOnline} onConfirm={deleteSession} onClose={() => deleteTarget.set(null)} />
    </View>
  );
}

mount(() => {
  if (!desktopAvailable) return <App />;
  Application.on("reopen", show);
  const frameless = platform.os === "windows";
  return (
    <Window id="main" title={t("app.name")} frame={frameless ? "none" : "default"} titleBar={frameless ? undefined : { style: "hidden", height: WINDOW_BAR_H }} closeOnPress={false} onClosePress={() => window?.hide()} ref={(w) => (window = w)}>
      <App />
    </Window>
  );
});
