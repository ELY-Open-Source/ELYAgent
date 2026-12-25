import { batch, cleanup, computed, createAnimatedValue, effect, keymap, Keyboard, lifecycle, mount, platform, reduceMotion, signal, Storage, untracked, View } from "nsh";
import { Application, isAvailable as desktopAvailable, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { createAutomations } from "./automations/view";
import { DesktopLayout } from "./chrome/DesktopLayout";
import { createFold } from "./chrome/fold";
import { createDock } from "./chrome/dock";
import { createHistory, type Place } from "./chrome/history";
import { createSettingsDoor } from "./chrome/settingsDoor";
import { WINDOW_BAR_H } from "./chrome/WindowBar";
import type { Attach } from "./protocol/Attach";
import { caret } from "./composer/Composer";
import { createComposerState } from "./composer/state";
import { modelName } from "./composer/model";
import { createSessionComposer } from "./composer/SessionComposer";
import { Flow } from "./flow/Flow";
import { quoted } from "./flow/model";
import { MobileOnboarding } from "./mobile/MobileOnboarding";
import { MobileShell } from "./mobile/MobileShell";
import { WorkerStrip } from "./mobile/WorkerStrip";
import { machineCatalogs } from "./net/catalog";
import { createNotify } from "./net/notify";
import { checkOnce, createUpdates, nshSource } from "./net/update";
import type { ThreadView } from "./net/core";
import { useDesktopCoreLauncher } from "./net/desktopCore";
import { createLinkStatus } from "./net/linkStatus";
import { connectMachines } from "./net/machines";
import { connectMobileMachines } from "./net/mobile";
import { DockPanel } from "./panel/DockPanel";
import { createSessionPanel } from "./panel/SessionPanel";
import { FollowupStore } from "./panel/followup";
import { createChanged } from "./panel/changed";
import { dockMax, dockOver, dockWidth, workerState, type PanelMode } from "./panel/model";
import type { LinkChoice } from "./protocol/LinkChoice";
import type { Session } from "./protocol/Session";
import { createContinue, createMachineRpc, createSessionActions, listAgentsOf } from "./session/actions";
import { newDraft, nextDraft } from "./session/draft";
import { createExport } from "./session/export";
import { createFirstRun } from "./session/firstRun";
import { dropGone } from "./session/gone";
import { DeleteDialog, type DeleteTarget } from "./session/DeleteDialog";
import { folderName } from "./session/model";
import { Onboarding } from "./session/Onboarding";
import { ThreadHeader } from "./session/ThreadHeader";
import { AgentsPage } from "./settings/AgentsPage";
import { ConnectionPage } from "./settings/ConnectionPage";
import { IconKey } from "./settings/controls";
import { keepAppFonts, PrefsStore, windowLook } from "./settings/prefs";
import { SettingsPane } from "./settings/Settings";
import { ofMachine, SettingsSidebar, type SettingsTab } from "./settings/SettingsNav";
import { appCommands } from "./commands/app";
import { modHeld } from "./commands/jump";
import { bindCommands, CommandPalette } from "./commands/Palette";
import { createRecent } from "./commands/recent";
import { createShortcuts } from "./commands/shortcuts";
import { McpPage } from "./settings/McpPage";
import { SkillsPage } from "./settings/SkillsPage";
import { WorkflowsPage } from "./settings/WorkflowsPage";
import { showTray } from "./tray/icon";
import { canCreate, fallbackSelection, isSelected, openSession, selectionExists, unread, type ThreadSelection } from "./tree/model";
import { renderConnNotice, renderExportNotice, renderMobileBoot, renderMobileEmptyState } from "./tree/Notice";
import { MachineCard } from "./tree/MachineCard";
import { markSeen } from "./tree/seen";
import { SessionTree, type TreeControls } from "./tree/SessionTree";


type NavState = {
  selection: ThreadSelection;
  seq: number;
};

let window: WindowRef | undefined;
/** The main window, once made: whether it is on screen gates marking replies read. */
const mainWindow = signal<WindowRef | undefined>(undefined);
const show = () => window?.focus();

function App(props: { prefs: PrefsStore }) {
  const desktop = platform.desktop;
  const followups = new FollowupStore();
  const composerState = createComposerState({ store: Storage, machine: () => draft.machine()?.id ?? null });
  if (desktopAvailable) cleanup(Application.on("quit", () => Promise.all([composerState.flushAll(), exporter?.stop()]).then(() => {})));
  effect(() => {
    if (lifecycle() !== "active") void composerState.flushAll();
  });
  const prefs = props.prefs;
  const { settings, settingsPageOpen, settingsMachine, settingsButton, closeSettings, openPage, openConnectionSettings, openAgentsSettings, toggleSettings } = createSettingsDoor({ desktop, machine: () => activeMachineId() });

  const nav = signal<NavState | null>(null);
  const mainNav = signal<NavState | null>(null);
  const selected = () => nav()?.selection ?? null;
  const view = signal<ThreadView | null>(null);
  const mainView = signal<ThreadView | null>(null);
  /** The selection whose thread Core pushes now; a Worker's starts once the main thread's reads end. */
  const watching = signal<NavState | null>(null);
  const dockOpen = () => prefs.dock().open;
  const dockMode = () => prefs.dock().mode;
  const threadRow = signal(0);
  const detailOpen = signal(false);
  const onboardingReady = signal(desktop);
  const onboarding = signal(false);
  const onboardingRevealing = signal(false);
  const deleteTarget = signal<DeleteTarget | null>(null);
  const shellOpacity = createAnimatedValue(1);
  let navSeq = 0;
  let watchedMachine: string | null = null;

  const onDropMachine = (id: string) => {
    followups.pruneMachine(id, []);
    catalogs.drop(id);
    composerState.prunePrefix(`${id}:`);
    automations.dropMachine(id);
    rpc.dropMachine(id);
    if (deleteTarget()?.machine === id && !deleteTarget()!.listed) deleteTarget.set(null);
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

  const draft = newDraft(machines, () => selected() === null && !automations.open());
  const activeMachineId = computed(() => selected()?.machine ?? draft.machine()?.id ?? null);
  const catalogs = machineCatalogs(coreFor, activeMachineId);
  const input = caret();
  const notify = desktop ? createNotify() : null;
  const automations = createAutomations({
    machines,
    coreFor,
    draft: draft.current,
    listedAgents: (m) => catalogs.listedAgents(m),
    agentsMissing: (m) => catalogs.agentsMissing(m),
    fetchAgents: (m) => catalogs.fetchAgents(m),
    openRun: (machine, session) => pickFromTree({ machine, session, thread: "main" }),
    mutes: notify ?? undefined,
  });
  const runs = (pick: (s: Session) => boolean) => computed(() => machines().some((m) => m.sessions.some((s) => automations.isRun(m.machine.id, s) && pick(s))));
  const runUnread = runs(unread);
  const runRunning = runs((s) => s.status === "running");

  effect(() => {
    for (const entry of machines()) {
      const core = coreFor(entry.machine.id);
      if (core) dropGone(entry.machine.id, core, followups, composerState);
    }
  });

  const listDirs = (path: string | null) => {
    const id = draft.machine()?.id;
    const core = coreFor(id);
    if (!core) return Promise.reject(new Error(`machine ${id ?? "none"} offline`));
    return core.call("dirs.list", { path });
  };

  const firstRun = createFirstRun({ desktop, machines, machine: activeMachineId, settingsOpen: settings.wanted, catalogs });

  /** Goes to a fresh draft, in `place` when given; `keep` carries the open draft's attachments over (`nextDraft`). */
  const leave = (keepDetailOpen = false, place: { machine: string; dir: string } | null = null, keep = false) => {
    nav.set(null);
    mainNav.set(null);
    view.set(null);
    mainView.set(null);
    nextDraft(draft, composerState, place, keep);
    coreFor(watchedMachine)?.leave();
    watchedMachine = null;
    if (!desktop && !keepDetailOpen) detailOpen.set(false);
  };

  effect(() => {
    if (!desktop && mobileConn && (mobileConn.revoked() || mobileConn.expired()) && detailOpen()) {
      batch(() => {
        automations.show(false);
        leave();
      });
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

  if (desktop && desktopConn && desktopAvailable) showTray(machines, desktopConn.local.listed, show);
  notify?.watch({
    machines,
    listed: (machine) => coreFor(machine)?.listed() === true,
    selected,
    viewing: (machine, session) => mainWindow()?.state()?.focused === true && !settings.wanted() && selected()?.machine === machine && selected()?.session === session,
    open: (sel) => (show(), pickFromTree(sel)),
  });

  const pick = (next: ThreadSelection) => {
    if (isSelected(selected(), next.machine, next.session, next.thread)) return;
    const target = coreFor(next.machine);
    if (!target) return;
    if (watchedMachine && watchedMachine !== next.machine) {
      coreFor(watchedMachine)?.leave();
    }
    watchedMachine = next.machine;
    const nextNav: NavState = { selection: next, seq: ++navSeq };
    const prevMain = mainNav();
    const sameMain = prevMain !== null && prevMain.selection.machine === next.machine && prevMain.selection.session === next.session;
    if (next.thread !== "main") {
      // Core pushes one thread per connection: let the main thread's next page arrive, then move the watch to the Worker.
      const current = mainView();
      const main = sameMain && current ? current : target.watch(next.session, "main");
      batch(() => {
        if (!sameMain) {
          mainNav.set({ selection: { ...next, thread: "main" }, seq: nextNav.seq });
          mainView.set(main);
        }
        nav.set(nextNav);
        view.set(target.view(next.session, next.thread));
      });
      void target.arrived(main).then((ok) => {
        if (nav() !== nextNav) return;
        if (!ok) console.warn(`app: reading main of ${next.session} failed before watching ${next.thread}; it fills when watched again`);
        target.watch(next.session, next.thread);
        watching.set(nextNav);
      });
      return;
    }
    const nextView = target.watch(next.session, next.thread);
    watching.set(nextNav);
    nav.set(nextNav);
    view.set(nextView);
    if (!sameMain) mainNav.set(nextNav);
    mainView.set(nextView);
  };

  const pickFromTree = (next: ThreadSelection) => {
    batch(() => {
      closeSettings(false);
      automations.show(false);
      pick(next);
      if (!desktop) detailOpen.set(true);
    });
  };

  const startNewSession = (at: { machine: string; dir: string } | null) => {
    if (!canCreate(machines())) return;
    batch(() => {
      closeSettings(false);
      automations.show(false);
      const open = selected();
      const dir = session()?.dir;
      const place = at ?? (open && dir ? { machine: open.machine, dir } : null);
      leave(!desktop, place, !open);
      if (!desktop) detailOpen.set(true);
    });
    input.focus();
  };

  /** A new automation goes where the new session would: the open session's machine and folder, else the draft as it is. */
  const openAutomations = () =>
    batch(() => {
      closeSettings(false);
      const open = selected();
      const dir = session()?.dir;
      if (open) leave(!desktop, dir ? { machine: open.machine, dir } : null);
      automations.show(true);
      if (!desktop) detailOpen.set(true);
    });

  const session = openSession(selected, (machine) => coreFor(machine)?.sessions());
  const machineOnline = (id: string | null) => !!id && machines().some((m) => m.machine.id === id && m.machine.online);
  const online = computed(() => machineOnline(activeMachineId()));

  const isDraft = computed(() => selected() === null);
  /** The open session is a run of an automation: its path is 自动化 / title, and the sidebar stays on the automations row. */
  const runOpen = computed(() => {
    const sel = selected();
    const cur = session();
    return sel !== null && cur !== null && automations.isRun(sel.machine, cur);
  });
  const folderTitle = () => (selected() && session() ? (runOpen() ? t("automations.title") : folderName(session()!.dir)) : null);
  const isWorker = computed(() => {
    const cur = selected();
    return cur !== null && cur.thread !== "main";
  });
  const dockShown = () => dockOpen() && !isDraft() && !automations.open();
  const fold = createFold(prefs, dockShown);
  /** What the panel's tabs have to tell: the files the latest turn changed, once read, and the Workers at work. */
  const counts = (mode: PanelMode) =>
    mode === "changes" ? changed.of(selected(), mainView()?.turn() ?? null) : mode === "workers" ? (session()?.workers ?? []).filter((w) => workerState(w, online()) === "running").length : 0;
  const hasWorkers = () => isWorker() || (session()?.workers?.length ?? 0) > 0;
  if (desktop) {
    effect(() => {
      if (!isWorker()) return;
      void prefs.setDock({ open: true, mode: "workers" });
    });
  }

  const openConsult = (sel: ThreadSelection, role: string) => {
    const next: ThreadSelection = { ...sel, thread: role };
    if (selectionExists(machines(), next)) pick(next);
  };

  /** Edit and resend and file rewinds on the main thread's user messages. */
  const messageActions = (sel: ThreadSelection) => ({
    onEdit: (text: string) => {
      composerState.setDraft(`${sel.machine}:${sel.session}`, text);
      input.focus();
    },
    onQuote: (text: string) => {
      void composerState.append(`${sel.machine}:${sel.session}`, (draft) => quoted(draft, text));
      input.focus();
    },
    onRewind: (turn: number) => rpc.rewind(sel, turn).then(() => undefined),
    onUndo: () => rpc.rewind(sel).then(() => undefined),
    checkpoints: () => session()?.base != null,
    rewound: () => session()?.undoable ?? null,
    partly: () => session()?.partly === true,
  });

  /** Goes to an event of the main thread, null for its latest; what is not read yet is only read once an open Worker gives the pushes back, and then its page closes. */
  const jumpMain = (sel: ThreadSelection, main: ThreadView, seq: number | null) => {
    const s = session();
    const latest = () => !main.behind && s?.status !== "running" && (s?.ended ?? 0) <= (main.last() ?? 0);
    if (isWorker() && !(seq === null ? latest() : main.holds(seq))) handleWorkerBack();
    return coreFor(sel.machine)?.jump(main, seq) ?? Promise.resolve(false);
  };

  const mainFlow = () => {
    const current = mainView();
    const sel = mainNav()?.selection;
    if (!current || !sel) return firstRun.shown() ? <Onboarding agents={firstRun.agents} failed={firstRun.failed} onReload={firstRun.reload} dir={() => draft.current().dir} onManage={openAgentsSettings} /> : null;
    current.restarts();
    return (
      <Flow
        events={current.events}
        status={() => session()?.status ?? null}
        retryAt={() => session()?.retry_at ?? null}
        limitWait={() => session()?.limit_wait}
        onOpen={(role) => openConsult(sel, role)}
        turnDiff={(turn) => changed.read(sel, turn).then((r) => r.text)}
        online={online}
        canContinue={canContinue}
        onContinue={resume}
        onOlder={(ready) => coreFor(sel.machine)?.older(current, ready) ?? Promise.resolve()}
        more={() => !current.complete()}
        head={() => current.head}
        onTrim={(seq) => coreFor(sel.machine)?.trim(current, seq)}
        readers={current.readers}
        readTurns={(after) => coreFor(sel.machine)?.call("thread.turns", { session: sel.session, thread: "main", after }) ?? Promise.reject(new Error(`machine ${sel.machine} is gone`))}
        onJump={(seq) => jumpMain(sel, current, seq)}
        behind={() => current.behind}
        {...messageActions(sel)}
      />
    );
  };

  const workerFlow = () => {
    const current = view();
    const sel = selected();
    if (!current || !sel || sel.thread === "main") return null;
    current.restarts();
    return (
      <Flow
        events={current.events}
        status={() => null}
        onOpen={() => {}}
        // Core reads only the thread it watches, which this one becomes once the main thread's page arrived.
        online={() => online() && watching() === nav()}
        onContinue={resume}
        onOlder={(ready) => coreFor(sel.machine)?.older(current, ready) ?? Promise.resolve()}
        more={() => !current.complete()}
        head={() => current.head}
        onTrim={(seq) => coreFor(sel.machine)?.trim(current, seq)}
        readers={current.readers}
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
    return !created.moved;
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
  const changed = createChanged(rpc.turnDiff);

  const { localOnline, tailscaleExpired, via, syncLinkStatus } = createLinkStatus(desktopConn, refreshMachines);
  let deployedTo: string | null = null;
  effect(() => {
    const state = desktopConn?.local.deploy();
    const done = state?.state === "done" ? `${state.url} ${state.code}` : null;
    if (!desktopConn || done === null || done === deployedTo) return;
    deployedTo = done;
    untracked(() => {
      refreshMachines();
      desktopConn.local.call("link.get").then(syncLinkStatus, (e: unknown) => console.error(`app: link.get after deploy failed: ${e}`));
    });
  });
  const connOnline = () => (desktop ? localOnline() : true);
  const update = platform.os === "ios" ? undefined : createUpdates(desktopConn && platform.os === "linux" ? { kind: "core", online: localOnline, call: () => desktopConn.local.call("update.check") } : nshSource(), () => (desktopConn ? !desktopConn.local.listed() || desktopConn.local.sessions().some((s) => s.status === "running") : false));
  if (update) checkOnce(update);
  const getLink = () => (desktopConn ? desktopConn.local.call("link.get") : mobileConn!.getLink());
  const setLink = (choice: LinkChoice) => (desktopConn ? desktopConn.local.call("link.set", choice) : mobileConn!.setLink(choice));

  const actions = createSessionActions({
    selected,
    coreFor,
    onDraftGoal: (on) => draft.goal(on),
    listedAgents: catalogs.listedAgents,
  });
  const { canContinue, resume } = createContinue({ selected, online, state: composerState, send: actions.send });

  const exporter = createExport({
    coreFor,
    // The reason shows in the sidebar.
    onFailed: () => fold.reveal(),
    names: (machine, s) => ({
      agent: catalogs.listedAgents(machine)?.find((a) => a.decl.id === s.agent)?.decl.name ?? s.agent,
      model: s.model ? modelName(catalogs.agentCatalog(machine, s.agent), s.model) : null,
    }),
  });

  /** The connection's state, which goes first, or how an export goes. */
  const notice = () => connNotice() ?? (exporter ? renderExportNotice(exporter) : null);
  const connNotice = () =>
    !desktop && mobileConn
      ? renderConnNotice({ desktop: false, state: mobileConn.connState(), onOpenConnection: openConnectionSettings })
      : renderConnNotice({
          desktop: true,
          state: desktopConn!.local.state(),
          starting: desktopLauncher?.starting(),
          stuck: desktopLauncher?.stuck(),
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
    if (!automations.open()) return leave();
    batch(() => {
      automations.show(false);
      detailOpen.set(false);
    });
  };

  const handleWorkerBack = () => {
    const cur = selected();
    if (cur && cur.thread !== "main") pick({ ...cur, thread: "main" });
  };

  /** The main thread's or the draft's header: a back arrow on a phone, the panel key on a desktop. */
  const renderMainHeader = (onBack?: () => void) => (
    <ThreadHeader
      transitionKey={() => {
        const cur = mainNav();
        return cur && selected() ? `${cur.selection.machine}:${cur.selection.session}:main:${cur.seq}` : `new:${draft.current().rev}`;
      }}
      draft={isDraft}
      title={() => (selected() ? (session()?.title ?? "") : t("session.new"))}
      folder={folderTitle}
      parentTitle={() => null}
      showBack={() => !desktop}
      focusOnMount={!desktop}
      onBack={onBack}
      trailing={() =>
        !desktop || isDraft() ? null : (
          <IconKey testID="panel-toggle" glyph="panelRight" label={t(dockOpen() ? "panel.close" : "panel.open")} onPress={() => dock.set(!dockOpen())} />
        )
      }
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

  /** Closing the dock, or leaving its Workers tab, returns the watch to the main thread. */
  const dock = createDock(prefs, { open: isWorker, leave: () => handleWorkerBack() });

  const shortcuts = desktop ? createShortcuts() : null;
  const sendKey = () => shortcuts?.send() ?? null;
  const renderPanel = createSessionPanel({
    desktop,
    selected,
    session,
    mainView,
    mainMachine: () => mainNav()?.selection.machine ?? null,
    isWorker,
    online,
    coreFor,
    catalogs,
    rpc: { ...rpc, turnDiff: changed.read },
    followups,
    pick,
    onWorkerBack: handleWorkerBack,
    workerFlow,
    sendKey,
  });

  markSeen({
    desktop,
    main: () => mainNav()?.selection ?? null,
    session,
    last: () => mainView()?.last() ?? null,
    thread: () => nav()?.selection.thread ?? "main",
    pushed: () => watching()?.selection ?? null,
    settingsOpen: settings.wanted,
    windowVisible: () => mainWindow()?.state()?.visible === true,
    appActive: () => lifecycle() === "active",
    detailOpen,
    ready: (machine) => coreFor(machine)?.state() === "open" && coreFor(machine)?.listed() === true,
    update: rpc.update,
  });

  const renderComposer = createSessionComposer({
    desktop,
    selected,
    session,
    mainView,
    mainMachine: () => mainNav()?.selection.machine ?? null,
    isDraft,
    isWorker,
    covered: () => settings.wanted() || automations.open(),
    watched: () => watching() === nav(),
    online,
    activeMachineId,
    machines,
    coreFor,
    catalogs,
    rpc,
    actions,
    draft,
    state: composerState,
    inputRef: input.ref,
    listDirs,
    refreshMachines,
    onSend: sendMessage,
    onStop: stopTurn,
    onWorkerBack: handleWorkerBack,
    sendKey,
    onOpen: pickFromTree,
  });

  const renderConnection = () => (
    <ConnectionPage
      online={connOnline}
      onGet={getLink}
      onSet={setLink}
      onLinked={() => (mobileConn ? mobileConn.refresh(false) : refreshMachines())}
      onStatus={desktop ? syncLinkStatus : undefined}
      deploy={
        desktopConn
          ? {
              start: () => void desktopConn.local.startDeploy(),
              cancel: () => desktopConn.local.call("link.deploy.cancel").then(() => undefined),
              state: desktopConn.local.deploy,
              starting: desktopConn.local.deployStarting,
              refused: desktopConn.local.deployRefused,
            }
          : undefined
      }
    />
  );

  const renderAgents = (machineId: () => string | null) => (
    <AgentsPage
      machineId={machineId}
      online={machineOnline}
      onList={rpc.listAgents}
      onLogin={rpc.loginAgent}
      onUpdate={rpc.updateAgent}
      listed={catalogs.listedAgents}
      catalog={catalogs.agentCatalog}
    />
  );

  const renderWorkflows = (machineId: () => string | null) => (
    <WorkflowsPage
      machineId={machineId}
      online={machineOnline}
      onListWorkflows={catalogs.fetchWorkflows}
      onListAgents={(id) => rpc.listAgents(id)}
      initialWorkflows={catalogs.cachedWorkflows}
      catalog={catalogs.agentCatalog}
      initialAgents={catalogs.cachedAgents}
      onSave={rpc.saveWorkflow}
      onDelete={rpc.deleteWorkflow}
    />
  );

  const renderMcp = (machineId: () => string | null) => (
    <McpPage machineId={machineId} online={machineOnline} onList={rpc.listMcp} onSave={rpc.saveMcp} onCheck={rpc.checkMcp} onListAgents={(id) => rpc.listAgents(id)} />
  );

  const renderSkills = (machineId: () => string | null) => {
    listAgentsOf(machineId, machineOnline, catalogs);
    return <SkillsPage machineId={machineId} agents={() => catalogs.listedAgents(machineId())?.filter((a) => a.enabled.on).map((a) => ({ id: a.decl.id, name: a.decl.name })) ?? null} agentsFailed={catalogs.agentsFailed} online={machineOnline} onList={rpc.listAllSkills} onSwitch={rpc.switchSkill} switching={rpc.skillsSwitching} failure={rpc.skillsFailure} />;
  };

  const renderWorkerBar = () => (
    <WorkerStrip
      workers={() => session()?.workers ?? []}
      online={online}
      onOpen={(role) => {
        const cur = selected();
        if (cur) pick({ ...cur, thread: role });
      }}
    />
  );

  const offered = () => {
    const st = update?.online() ? update.state() : null;
    return st && "offer" in st && st.offer ? st.offer.version : null;
  };
  const renderMachineCard = () => (
    <MachineCard
      name={() => machines().find((m) => m.machine.id === "local")?.machine.name ?? ""}
      link={via}
      core={desktopConn!.local.state}
      listed={desktopConn!.local.listed}
      update={offered}
      onOpen={() => (offered() ? openPage("general") : openConnectionSettings())}
    />
  );

  const renderSessionTree = () => (
    <SessionTree
      machines={machines}
      selected={selected}
      lit={() => !runOpen()}
      onSelect={pickFromTree}
      onNew={startNewSession}
      onDelete={desktop ? (target) => deleteTarget.set(target) : undefined}
      onUpdate={(target, change) => rpc.update(target, change).then(() => undefined)}
      onExport={exporter?.run}
      exporting={exporter?.busy}
      onSettings={toggleSettings}
      settingsOpen={settings.wanted}
      settingsRef={settingsButton}
      deferFocus={settings.deferFocus}
      chromeOpacity={settings.treeOpacity}
      notice={notice}
      skipped={() => machines().map(({ machine }) => ({ machine, sessions: coreFor(machine.id)?.skipped() ?? [], more: coreFor(machine.id)?.skippedMore() ?? 0 }))}
      emptyState={desktop ? undefined : mobileEmpty}
      controls={(c) => (tree = { ...c, search: () => (fold.reveal(), c.search()), rename: (machine, id) => (fold.reveal(), c.rename(machine, id)) })}
      numbered={mod.held}
      taken={(n) => shortcuts?.holder(`mod+${n}`) !== undefined}
      automations={{ open: () => automations.open() || runOpen(), onOpen: openAutomations, unread: runUnread, running: runRunning, count: automations.count }}
      run={automations.isRun}
      view={{ now: prefs.tree, set: (v) => void prefs.setTree(v) }}
      newKey={shortcuts ? () => (shortcuts.keys("new") === null ? null : keymap.label(shortcuts.keys("new")!)) : undefined}
      footer={desktopConn ? renderMachineCard : undefined}
    />
  );

  const paletteOpen = signal(false);
  let tree: TreeControls | undefined;
  const recent = createRecent({ machines, selected, isRun: automations.isRun, open: pickFromTree, settled: input.focus });
  /** Steps between sessions with the focus in no field, which would keep Ctrl's release from the app; it goes to the input where the steps end. */
  const stepping = (by: 1 | -1) => {
    Keyboard.dismiss();
    if (shortcuts?.keys(by > 0 ? "next_session" : "previous_session")?.startsWith("ctrl+")) mod.hold();
    recent.step(by);
  };
  const mod = modHeld(() => mainWindow()?.state()?.focused !== false);
  effect(() => {
    if (!mod.control()) recent.settle();
  });
  /** Whose settings the open page shows. */
  const paneMachine = signal<string | null>(null);
  const history = createHistory({
    here: () => {
      const sel = selected();
      if (settings.wanted()) return { at: "settings", tab: settings.tab(), machine: ofMachine(settings.tab()) ? (settingsMachine() ?? paneMachine()) : null };
      return automations.open() ? { at: "automations" } : sel && { at: "session", machine: sel.machine, session: sel.session };
    },
    can: (p: Place) => (p.at === "settings" ? !p.machine || machines().some((m) => m.machine.id === p.machine) : p.at !== "session" || (machineOnline(p.machine) && selectionExists(machines(), { ...p, thread: "main" }))),
    go: (p: Place) => (p.at === "settings" ? openPage(p.tab, p.machine) : p.at === "automations" ? openAutomations() : pickFromTree({ machine: p.machine, session: p.session, thread: "main" })),
  });
  const commands = appCommands({ history, recent: { others: recent.others, step: stepping }, selected, session, online, canContinue, dockOpen, setDock: dock.set, settings, toggleSettings, canCreate: () => canCreate(machines()), startNewSession, openAutomations, stopTurn, resume, deleteTarget, tree: () => tree, palette: paletteOpen, exportSession: exporter?.run, exporting: exporter?.busy, toggleSidebar: desktop ? fold.toggle : undefined });
  if (shortcuts)
    bindCommands(commands, shortcuts, (n) => {
      const to = settings.wanted() ? undefined : tree?.jumps()[n - 1];
      if (to) pickFromTree(to);
    });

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
                  showComposer={() => !automations.open()}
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
                  header={({ onBack }) => (automations.open() ? automations.header(onBack) : renderMainHeader(onBack))}
                  workerBar={renderWorkerBar}
                  flow={() => (automations.open() ? automations.page() : mainFlow())}
                  composer={({ compact, height }) => (automations.open() ? null : renderComposer(compact, height))}
                  workerHeader={({ onBack }) => renderWorkerHeader(onBack)}
                  workerFlow={workerFlow}
                  hasWorkers={hasWorkers}
                  counts={counts}
                  panel={renderPanel}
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
                      mcp={renderMcp}
                      skills={renderSkills}
                      update={update}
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
    <View style={{ flex: 1 }} onKeyDown={mod.onKeyDown} onKeyUp={mod.onKeyUp}>
    <DesktopLayout
      prefs={prefs}
      settings={settings}
      fold={fold}
      history={history}
      onRow={(width) => threadRow.set(width)}
      panelOver={() => dockOver(threadRow())}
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
          machine={settingsMachine}
          onMachine={(id) => paneMachine.set(id)}
          paneOpacity={settings.navOpacity}
          translucent={translucent}
          connection={renderConnection}
          agents={renderAgents}
          workflows={renderWorkflows}
          mcp={renderMcp}
          skills={renderSkills}
          notify={notify ?? undefined}
          update={update}
          shortcuts={{ table: shortcuts!, label: (id) => commands[id].label() }}
        />
      )}
      header={() => (automations.open() ? automations.header() : renderMainHeader())}
      flow={() => (automations.open() ? automations.page() : mainFlow())}
      panel={() =>
        !dockShown() ? null : (
          <DockPanel
            mode={dockMode}
            onMode={(mode) => dock.set(undefined, mode)}
            hasWorkers={hasWorkers}
            counts={counts}
            width={() => dockWidth(prefs.dock().width, threadRow())}
            max={() => dockMax(threadRow())}
            onWidth={(want) => void prefs.setDock({ width: dockWidth(want, threadRow()) })}
            body={renderPanel}
            onClose={() => dock.set(false)}
          />
        )
      }
      composer={(height) => (automations.open() ? null : renderComposer(undefined, height))}
      // The first-run card has the column's middle itself.
      start={{ on: () => isDraft() && !automations.open() && !firstRun.shown() }}
      dialog={() => (
        <>
          <DeleteDialog target={deleteTarget} online={machineOnline} onConfirm={deleteSession} onClose={() => deleteTarget.set(null)} />
          <CommandPalette open={paletteOpen} commands={commands} shortcuts={shortcuts!} sessions={{ recent: recent.others, find: recent.find, open: (machine, session) => pickFromTree({ machine, session, thread: "main" }) }} onClose={() => paletteOpen.set(false)} />
        </>
      )}
    />
    </View>
  );
}

mount(() => {
  const prefs = new PrefsStore();
  void prefs.restore();
  keepAppFonts();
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
      ref={(w) => {
        window = w;
        mainWindow.set(w);
      }}
    >
      <App prefs={prefs} />
    </Window>
  );
});
