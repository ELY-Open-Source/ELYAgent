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
  untracked,
  View,
  type ViewRef,
} from "nsh";
import { Application, isAvailable as desktopAvailable, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { DesktopLayout } from "./chrome/DesktopLayout";
import { WINDOW_BAR_H } from "./chrome/WindowBar";
import { Approval, asksFrom, type Ask } from "./composer/Approval";
import type { Attach } from "./protocol/Attach";
import { caret, Composer, createComposerState } from "./composer/Composer";
import { cachedLevelsFor } from "./composer/model";
import { Flow } from "./flow/Flow";
import { CONTINUE } from "./flow/model";
import { MobileOnboarding } from "./mobile/MobileOnboarding";
import { MobileShell } from "./mobile/MobileShell";
import { WorkerStrip } from "./mobile/WorkerStrip";
import { machineCatalogs } from "./net/catalog";
import type { ThreadView } from "./net/core";
import { useDesktopCoreLauncher } from "./net/desktopCore";
import { createLinkStatus } from "./net/linkStatus";
import { connectMachines } from "./net/machines";
import { connectMobileMachines } from "./net/mobile";
import { FloatPanel } from "./panel/FloatPanel";
import { FilesPanel } from "./panel/FilesPanel";
import { FollowupStore } from "./panel/followup";
import { FollowupPanel } from "./panel/FollowupPanel";
import type { LinkChoice } from "./protocol/LinkChoice";
import type { Session } from "./protocol/Session";
import { createMachineRpc, createSessionActions } from "./session/actions";
import { newDraft } from "./session/draft";
import { DeleteDialog, type DeleteTarget } from "./session/DeleteDialog";
import { folderName } from "./session/model";
import { NewSession } from "./session/NewSession";
import { ThreadHeader } from "./session/ThreadHeader";
import { AgentsPage } from "./settings/AgentsPage";
import { ConnectionPage } from "./settings/ConnectionPage";
import { PrefsStore, windowLook } from "./settings/prefs";
import { createSettingsNav, SettingsPane, SettingsSidebar, type SettingsTab } from "./settings/Settings";
import { WorkflowsPage } from "./settings/WorkflowsPage";
import { trayIcon } from "./tray/icon";
import { fallbackSelection, isSelected, selectionExists, type ThreadSelection } from "./tree/model";
import { renderConnNotice, renderMobileBoot, renderMobileEmptyState } from "./tree/Notice";
import { SessionTree } from "./tree/SessionTree";


type NavState = {
  selection: ThreadSelection;
  seq: number;
};

let window: WindowRef | undefined;
const show = () => window?.focus();

function App(props: { prefs: PrefsStore }) {
  const desktop = platform.desktop;
  const followups = new FollowupStore();
  const composerState = createComposerState();
  const prefs = props.prefs;
  let settingsBtnRef: ViewRef | undefined;
  const settings = createSettingsNav({ onEscape: () => closeSettings(true) });

  const nav = signal<NavState | null>(null);
  const mainNav = signal<NavState | null>(null);
  const selected = () => nav()?.selection ?? null;
  const view = signal<ThreadView | null>(null);
  const mainView = signal<ThreadView | null>(null);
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
  const desktopLauncher = desktopConn ? useDesktopCoreLauncher(desktopConn.local) : null;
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
    if (target.listed()) {
      const next = fallbackSelection(machines(), current);
      if (!next) untracked(() => leave());
      else if (next.thread !== current.thread) untracked(() => pick(next));
    }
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

  const pick = (next: ThreadSelection) => {
    if (isSelected(selected(), next.machine, next.session, next.thread)) return;
    const target = coreFor(next.machine);
    if (!target) return;
    if (watchedMachine && watchedMachine !== next.machine) {
      coreFor(watchedMachine)?.leave();
    }
    watchedMachine = next.machine;
    const nextNav: NavState = { selection: next, seq: ++navSeq };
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
      pick(next);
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
    return (
      !composerState.sending().has(key) &&
      !composerState.pendingConfig().has(key) &&
      !composerState.pendingGoal().has(key) &&
      !composerState.pendingSwarm().has(key)
    );
  };

  const openConsult = (sel: ThreadSelection, role: string) => {
    const next: ThreadSelection = { ...sel, thread: role };
    if (selectionExists(machines(), next)) pick(next);
  };

  const resume = () => {
    const current = selected();
    if (!current || !canContinue()) return;
    const key = `${current.machine}:${current.session}`;
    const target = coreFor(current.machine);
    if (!target) return;
    const tok = composerState.beginSending(key);
    actions.clearError(key);
    void target
      .call("session.send", { session: current.session, text: CONTINUE })
      .catch((e) => console.error(`app: sending Continue to ${current.session} failed: ${e}`))
      .finally(() => composerState.endSending(key, tok));
  };

  /** Edit and resend and file rewinds on the main thread's user messages. */
  const messageActions = (sel: ThreadSelection) => ({
    onEdit: (text: string) => {
      composerState.setDraft(`${sel.machine}:${sel.session}`, text);
      input.focus();
    },
    onRewind: (turn: number) => rpc.rewind(sel, turn).then(() => undefined),
    onUndo: () => rpc.rewind(sel).then(() => undefined),
    checkpoints: () => session()?.base != null,
    rewound: () => session()?.undoable ?? null,
  });

  const flow = () => {
    const current = view();
    const sel = selected();
    if (!current || !sel) return null;
    return (
      <Flow
        events={current.events}
        status={status}
        onOpen={(role) => openConsult(sel, role)}
        turnDiff={(turn) => rpc.turnDiff(sel, turn).then((r) => r.text)}
        online={online}
        canContinue={canContinue}
        onContinue={resume}
        onOlder={() => coreFor(sel.machine)?.older(current) ?? Promise.resolve()}
        more={() => !current.complete()}
        {...(sel.thread === "main" ? messageActions(sel) : {})}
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
        onOpen={(role) => openConsult(sel, role)}
        turnDiff={(turn) => rpc.turnDiff(sel, turn).then((r) => r.text)}
        online={online}
        canContinue={canContinue}
        onContinue={resume}
        onOlder={() => coreFor(sel.machine)?.older(current) ?? Promise.resolve()}
        more={() => !current.complete()}
        {...messageActions(sel)}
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

  const createSession = async (text: string, attach: Attach[]) => {
    const created = await draft.create(
      text,
      attach,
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

  const sendMessage = (text: string, attach: Attach[]) => {
    const current = selected();
    return current ? actions.send(text, attach) : createSession(text, attach);
  };

  const stopTurn = () => {
    const current = selected();
    if (!current) return Promise.reject(new Error("no session selected"));
    const target = coreFor(current.machine);
    if (!target) return Promise.reject(new Error("machine offline"));
    return target.call("session.stop", { session: current.session });
  };

  const rpc = createMachineRpc(coreFor, catalogs);

  const machineOnline = (id: string | null) => {
    if (!id) return false;
    return machines().some((m) => m.machine.id === id && m.machine.online);
  };

  const { localOnline, tailscaleExpired, syncLinkStatus } = createLinkStatus(desktopConn, refreshMachines);
  const connOnline = () => (desktop ? localOnline() : true);
  const getLink = () => (desktopConn ? desktopConn.local.call("link.get") : mobileConn!.getLink());
  const setLink = (choice: LinkChoice) => (desktopConn ? desktopConn.local.call("link.set", choice) : mobileConn!.setLink(choice));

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
          starting: desktopLauncher?.starting(),
          tailscaleExpired: tailscaleExpired(),
          onOpenConnection: openConnectionSettings,
          onRetry: desktopLauncher?.retry,
        });

  const mobileEmpty = () =>
    !desktop && mobileConn
      ? renderMobileEmptyState({
          state: mobileConn.connState(),
          onlineCount: machines().filter((m) => m.machine.online).length,
          onOpenConnection: openConnectionSettings,
          onRetry: () => mobileConn.refresh(true),
          onNewSession: () => startNewSession(null),
        })
      : null;

  const handleDetailBack = () => {
    const cur = selected();
    if (desktop && cur && cur.thread !== "main") {
      pick({ ...cur, thread: "main" });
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
      title={() => (selected() ? (session()?.title ?? "") : t("session.new"))}
      folder={() => (selected() && session() ? folderName(session()!.dir) : null)}
      parentTitle={() => null}
      showBack={() => true}
      focusOnMount
      onBack={onBack}
    />
  );

  const renderWorkerHeader = (onBack: () => void) => (
    <ThreadHeader
      transitionKey={() => {
        const cur = nav();
        return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : "worker:none";
      }}
      draft={() => false}
      title={() => selected()?.thread ?? ""}
      folder={() => null}
      parentTitle={() => session()?.title ?? ""}
      showBack={() => false}
      focusOnMount
      onBack={onBack}
    />
  );

  const renderHeader = (onBack: () => void) => (
    <ThreadHeader
      transitionKey={() => {
        const cur = nav();
        return cur ? `${cur.selection.machine}:${cur.selection.session}:${cur.selection.thread}:${cur.seq}` : `new:${draft.current().rev}`;
      }}
      draft={isDraft}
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
      onBack={onBack}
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
      forkable={() => {
        const s = session();
        const caps = s ? catalogs.agents().find((a) => a.decl.id === s.agent)?.caps : undefined;
        return caps ? caps.fork : null;
      }}
      onAsk={rpc.askFollowup}
    />
  );

  const renderFiles = () => (
    <FilesPanel
      target={() => {
        const cur = selected();
        return cur ? { machine: cur.machine, session: cur.session } : null;
      }}
      online={online}
      onTree={rpc.listFiles}
      onRead={rpc.readFile}
      onDiff={rpc.diffFiles}
    />
  );

  const asks = computed<Ask[]>(() => {
    const ids = session()?.permits ?? [];
    const sel = selected();
    if (!ids.length || !sel) return [];
    const main = mainView();
    const same = main && mainNav()?.selection.machine === sel.machine && main.session === sel.session;
    return asksFrom(ids, same ? main.events() : []);
  });
  effect(() => {
    const sel = selected();
    const main = mainView();
    if (!sel || !main || main.complete() || !asks().some((a) => a.request === null)) return;
    void coreFor(sel.machine)?.older(main);
  });

  const renderComposer = (compact?: () => boolean, height?: () => number) => (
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
      goalLimit={() => session()?.limit ?? null}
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
      commands={() => (selected() ? (session()?.commands ?? []) : [])}
      context={() => (selected() ? (session()?.context ?? null) : null)}
      files={() => {
        const cur = selected();
        return cur ? rpc.listFiles({ machine: cur.machine, session: cur.session }) : Promise.reject(new Error("no session selected"));
      }}
      onStop={stopTurn}
      onGoal={actions.switchGoal}
      onConfig={actions.updateConfig}
      permission={() => (selected() ? (session()?.permission ?? "auto") : draft.current().permission)}
      onPermission={(permission) => (selected() ? actions.updatePermission(permission) : draft.edit({ permission }))}
      queue={() => (selected() ? (session()?.queue ?? []) : [])}
      onQueue={(id, action) => {
        const sel = selected();
        return sel ? rpc.queue(sel, id, action) : Promise.reject(new Error("no session selected"));
      }}
      asking={() => asks().length > 0}
      height={height}
      approval={(room) => (
        <Approval
          asks={asks}
          room={room}
          online={online}
          running={() => session()?.status === "running"}
          onChoose={(id, option) => {
            const sel = selected();
            return sel ? rpc.permit(sel, id, option) : Promise.reject(new Error("no session selected"));
          }}
          onStop={stopTurn}
        />
      )}
      onSessionSwarm={actions.switchSwarm}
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
      onList={rpc.listAgents}
      onLogin={rpc.loginAgent}
      onUpdate={rpc.updateAgent}
      initialAgents={catalogs.cachedAgents}
      initialCatalog={catalogs.agentCatalog}
    />
  );

  const renderWorkflows = (machineId: () => string | null) => (
    <WorkflowsPage
      machineId={machineId}
      online={machineOnline}
      onListWorkflows={catalogs.fetchWorkflows}
      onListAgents={(id) => rpc.listAgents(id)}
      initialWorkflows={catalogs.cachedWorkflows}
      initialAgents={catalogs.cachedAgents}
      onSave={rpc.saveWorkflow}
      onDelete={rpc.deleteWorkflow}
    />
  );

  const renderWorkerBar = () => (
    <WorkerStrip
      machine={() => selected()?.machine ?? null}
      session={() => selected()?.session ?? null}
      workers={() => session()?.workers ?? []}
      online={online}
      onOpen={(role) => {
        const cur = selected();
        if (cur) pick({ ...cur, thread: role });
      }}
    />
  );

  const renderSessionTree = () => (
    <SessionTree
      machines={machines}
      selected={selected}
      onSelect={pickFromTree}
      onNew={startNewSession}
      onDelete={desktop ? (target) => deleteTarget.set(target) : undefined}
      onSettings={toggleSettings}
      settingsOpen={settings.wanted}
      settingsRef={(r) => (settingsBtnRef = r)}
      settingsCovers
      deferFocus={settings.deferFocus}
      chromeOpacity={settings.treeOpacity}
      notice={notice}
      emptyState={desktop ? undefined : mobileEmpty}
    />
  );

  if (!desktop) {
    return (
      <View class="flex-1 bg-background" style={{ position: "relative" }}>
        {!onboardingReady() ? (
          renderMobileBoot()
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
                  showComposer={() => true}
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
                  list={() => renderSessionTree()}
                  header={({ onBack }) => renderMainHeader(onBack)}
                  workerBar={renderWorkerBar}
                  flow={mobileMainFlow}
                  composer={({ compact, height }) => renderComposer(compact, height)}
                  workerHeader={({ onBack }) => renderWorkerHeader(onBack)}
                  workerFlow={mobileWorkerFlow}
                  followup={renderFollowup}
                  files={renderFiles}
                  settingsDir={({ onOpenPage }) => (
                    <SettingsSidebar
                      active={() => settings.wanted() && !settingsPageOpen()}
                      tab={settings.tab}
                      onSelect={onOpenPage}
                      onClose={() => closeSettings(true)}
                      chromeOpacity={settings.navOpacity}
                      showSelection={false}
                    />
                  )}
                  settingsPage={({ onBack }) => (
                    <SettingsPane
                      prefs={prefs}
                      machines={() => machines().map((m) => m.machine)}
                      tab={settings.tab}
                      onBack={onBack}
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
    <DesktopLayout
      prefs={prefs}
      settings={settings}
      onArea={(size) => flowArea.set(size)}
      onHide={() => window?.hide()}
      sessionTree={() => renderSessionTree()}
      settingsSidebar={() => (
        <SettingsSidebar
          active={settings.wanted}
          tab={settings.tab}
          onSelect={settings.select}
          onClose={() => closeSettings(true)}
          chromeOpacity={settings.navOpacity}
        />
      )}
      settingsPane={(translucent) => (
        <SettingsPane
          prefs={prefs}
          machines={() => machines().map((m) => m.machine)}
          tab={settings.tab}
          paneOpacity={settings.navOpacity}
          translucent={translucent}
          connection={renderConnection}
          agents={renderAgents}
          workflows={renderWorkflows}
        />
      )}
      header={() => renderHeader(handleDetailBack)}
      flow={flow}
      panel={() => (isDraft() ? null : <FloatPanel area={flowArea} followup={renderFollowup} files={renderFiles} />)}
      composer={() => (showComposer() ? renderComposer() : null)}
      dialog={() => <DeleteDialog target={deleteTarget} online={machineOnline} onConfirm={deleteSession} onClose={() => deleteTarget.set(null)} />}
    />
  );
}

mount(() => {
  const prefs = new PrefsStore();
  void prefs.restore();
  if (!desktopAvailable) return <App prefs={prefs} />;
  Application.on("reopen", show);
  const frameless = platform.os === "windows";
  const initLook = windowLook(platform.os, prefs.backdrop());
  return (
    <Window
      id="main"
      title={t("app.name")}
      frame={frameless ? "none" : "default"}
      titleBar={frameless ? undefined : { style: "hidden", height: WINDOW_BAR_H }}
      backdrop={initLook.backdrop}
      transparent={initLook.transparent}
      closeOnPress={false}
      onClosePress={() => window?.hide()}
      ref={(w) => (window = w)}
    >
      <App prefs={prefs} />
    </Window>
  );
});
