import { batch, cleanup, computed, createAnimatedValue, effect, lifecycle, mount, platform, reduceMotion, setAccessibilityFocus, signal, untracked, View, type ViewRef } from "nsh";
import { Application, isAvailable as desktopAvailable, Window, type WindowRef } from "nsh/desktop";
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
import { createNotify } from "./net/notify";
import { createUpdates, nshSource } from "./net/update";
import type { ThreadView } from "./net/core";
import { useDesktopCoreLauncher } from "./net/desktopCore";
import { createLinkStatus } from "./net/linkStatus";
import { connectMachines } from "./net/machines";
import { connectMobileMachines } from "./net/mobile";
import { ChangesPanel, latestTurn } from "./panel/ChangesPanel";
import { GitBar } from "./panel/GitBar";
import { DockPanel } from "./panel/DockPanel";
import { FilesPanel } from "./panel/FilesPanel";
import { FollowupStore } from "./panel/followup";
import { FollowupPanel } from "./panel/FollowupPanel";
import { DOCK, dockMax, dockOver, dockWidth, type PanelMode } from "./panel/model";
import { WorkersPanel } from "./panel/WorkersPanel";
import type { LinkChoice } from "./protocol/LinkChoice";
import type { Session } from "./protocol/Session";
import { createMachineRpc, createSessionActions } from "./session/actions";
import { newDraft } from "./session/draft";
import { DeleteDialog, type DeleteTarget } from "./session/DeleteDialog";
import { folderName } from "./session/model";
import { Onboarding } from "./session/Onboarding";
import { NewSession } from "./session/NewSession";
import { ThreadHeader } from "./session/ThreadHeader";
import { AgentsPage } from "./settings/AgentsPage";
import { ConnectionPage } from "./settings/ConnectionPage";
import { IconKey } from "./settings/controls";
import { PrefsStore, windowLook } from "./settings/prefs";
import { createSettingsNav, SettingsPane, SettingsSidebar, type SettingsTab } from "./settings/Settings";
import { appCommands } from "./commands/app";
import { bindCommands, CommandPalette } from "./commands/Palette";
import { createShortcuts } from "./commands/shortcuts";
import { WorkflowsPage } from "./settings/WorkflowsPage";
import { showTray } from "./tray/icon";
import { canCreate, fallbackSelection, isSelected, readUpTo, selectionExists, type ThreadSelection } from "./tree/model";
import { renderConnNotice, renderMobileBoot, renderMobileEmptyState } from "./tree/Notice";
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
  const composerState = createComposerState();
  const prefs = props.prefs;
  let settingsBtnRef: ViewRef | undefined;
  const settings = createSettingsNav({ onEscape: () => closeSettings(true) });

  const nav = signal<NavState | null>(null);
  const mainNav = signal<NavState | null>(null);
  const selected = () => nav()?.selection ?? null;
  const view = signal<ThreadView | null>(null);
  const mainView = signal<ThreadView | null>(null);
  /** The selection whose thread Core pushes now; a Worker's starts once the main thread's reads end. */
  const watching = signal<NavState | null>(null);
  const dockOpen = signal(false);
  const dockMode = signal<PanelMode>("changes");
  const dockWant = signal<number>(DOCK.initial);
  const threadRow = signal(0);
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
    settingsMachine.set(null);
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

  const openPage = (tab: SettingsTab) => (settings.wanted() ? settings.select(tab) : settings.show(tab));
  const openConnectionSettings = () => {
    openPage("connection");
    if (!desktop) settingsPageOpen.set(true);
  };
  const settingsMachine = signal<string | null>(null);
  const openAgentsSettings = () => {
    settingsMachine.set(activeMachineId());
    openPage("agents");
  };
  const reloadAgents = () => void catalogs.fetchAgents(activeMachineId()!).catch((e: unknown) => console.error(`app: agents.list for the first-run card failed: ${e}`));
  const firstRun = () => desktop && canCreate(machines()) && machines().every((m) => m.sessions.length === 0);
  effect(() => void (!settings.wanted() && untracked(() => firstRun() && activeMachineId() && reloadAgents())));

  const toggleSettings = () => {
    if (settings.wanted()) return closeSettings(true);
    settingsPageOpen.set(false);
    settings.show();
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

  if (desktop && desktopConn && desktopAvailable) showTray(machines, desktopConn.local.listed, show);
  const notify = desktop ? createNotify() : null;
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
      // Core pushes one thread per connection: let the main thread's reads end, then move the watch to the Worker.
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
      void target.filled(main).then((ok) => {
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
    if (next.thread === "main") {
      if (!sameMain) mainNav.set(nextNav);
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
    if (!canCreate(machines())) return;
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
  if (desktop) {
    effect(() => {
      if (!isWorker()) return;
      batch(() => {
        dockOpen.set(true);
        dockMode.set("workers");
      });
    });
  }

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
    partly: () => session()?.partly === true,
  });

  const mainFlow = () => {
    const current = mainView();
    const sel = mainNav()?.selection;
    if (!current || !sel) return firstRun() ? <Onboarding agents={() => catalogs.listedAgents(activeMachineId())} failed={() => catalogs.agentsFailed(activeMachineId())} onReload={reloadAgents} dir={() => draft.current().dir} onManage={openAgentsSettings} /> : null;
    return (
      <Flow
        events={current.events}
        status={() => session()?.status ?? null}
        retryAt={() => session()?.retry_at ?? null}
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

  const workerFlow = () => {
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

  const machineOnline = (id: string | null) => !!id && machines().some((m) => m.machine.id === id && m.machine.online);

  const { localOnline, tailscaleExpired, syncLinkStatus } = createLinkStatus(desktopConn, refreshMachines);
  const connOnline = () => (desktop ? localOnline() : true);
  const update = platform.os === "ios" ? undefined : createUpdates(desktopConn && platform.os === "linux" ? { kind: "core", online: localOnline, call: () => desktopConn.local.call("update.check") } : nshSource(), () => (desktopConn ? !desktopConn.local.listed() || desktopConn.local.sessions().some((s) => s.status === "running") : false));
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

  const handleDetailBack = () => leave();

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

  /** Closing the dock, or leaving its Workers tab, returns the watch to the main thread. */
  const setDock = (open: boolean, mode: PanelMode) => {
    if (isWorker() && (!open || mode !== "workers")) handleWorkerBack();
    batch(() => {
      dockOpen.set(open);
      dockMode.set(mode);
    });
  };

  const renderHeader = () => (
    <ThreadHeader
      transitionKey={() => {
        const cur = mainNav();
        return cur && selected() ? `${cur.selection.machine}:${cur.selection.session}:main:${cur.seq}` : `new:${draft.current().rev}`;
      }}
      draft={isDraft}
      title={() => (selected() ? (session()?.title ?? "") : t("session.new"))}
      folder={() => (selected() && session() ? folderName(session()!.dir) : null)}
      parentTitle={() => null}
      trailing={() =>
        isDraft() ? null : (
          <IconKey testID="panel-toggle" glyph="menu" label={t(dockOpen() ? "panel.close" : "panel.open")} onPress={() => setDock(!dockOpen(), dockMode())} />
        )
      }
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

  const mainTurn = computed(() => {
    const sel = selected();
    const main = mainView();
    return sel && main && main.session === sel.session && mainNav()?.selection.machine === sel.machine ? latestTurn(main.events()) : null;
  });

  const renderPanel = (mode: PanelMode) => {
    const target = () => {
      const cur = selected();
      return cur ? { machine: cur.machine, session: cur.session } : null;
    };
    if (mode === "files") return renderFiles();
    if (mode === "followup") return renderFollowup();
    if (mode === "workers") {
      return (
        <WorkersPanel
          workers={() => session()?.workers ?? []}
          open={() => (desktop && isWorker() ? selected()!.thread : null)}
          online={online}
          onOpen={(role) => {
            const cur = selected();
            if (cur) pick({ ...cur, thread: role });
          }}
          onBack={handleWorkerBack}
          flow={workerFlow}
        />
      );
    }
    return (
      <ChangesPanel
        target={target}
        turn={mainTurn}
        running={() => session()?.status === "running"}
        online={online}
        onDiff={rpc.turnDiff}
        more={() => {
          const main = mainView();
          return main !== null && !main.complete();
        }}
        onOlder={() => {
          const sel = selected();
          const main = mainView();
          if (sel && main) void coreFor(sel.machine)?.older(main);
        }}
        git={<GitBar target={target} online={online} running={() => session()?.status === "running"} stamp={() => `${session()?.ended ?? 0}:${session()?.status}:${mainTurn() ?? 0}`} title={() => session()?.title ?? ""} onGit={rpc.git} />}
      />
    );
  };

  /** Marks the main thread's last turn end read while it is on screen; Core's pushed `seen` ends it, a reconnect retries it. */
  const marking = new Set<string>();
  effect(() => {
    const sel = mainNav()?.selection;
    const cur = session();
    const main = mainView();
    if (!sel || !cur || !main || cur.id !== sel.session) return;
    const pushed = watching()?.selection;
    const ended = readUpTo({
      session: cur,
      pushedMain: pushed?.machine === sel.machine && pushed.session === sel.session && pushed.thread === "main",
      shown: !settings.wanted() && (desktop ? mainWindow()?.state()?.visible === true : lifecycle() === "active" && detailOpen()),
      online: coreFor(sel.machine)?.state() === "open",
      last: main.last(),
    });
    if (ended === null) return;
    const mark = `${sel.machine}:${cur.id}:${ended}`;
    if (marking.has(mark)) return;
    marking.add(mark);
    rpc
      .update(sel, { seen: ended })
      .catch((e: unknown) => console.error(`app: marking ${mark} read failed: ${e}`))
      .finally(() => marking.delete(mark));
  });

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
  if (desktop) {
    // A request that came while a Worker is watched is not in the main thread yet: watch the main thread to load it.
    effect(() => {
      if (isWorker() && watching() === nav() && asks().some((a) => a.request === null)) untracked(handleWorkerBack);
    });
  }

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
      retrying={() => Boolean(selected() && session()?.retry_at !== undefined)}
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
      files={(query) => {
        const cur = selected();
        return cur ? rpc.findFiles({ machine: cur.machine, session: cur.session }, query) : Promise.reject(new Error("no session selected"));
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
      onUpdate={(target, change) => rpc.update(target, change).then(() => undefined)}
      onSettings={toggleSettings}
      settingsOpen={settings.wanted}
      settingsRef={(r) => (settingsBtnRef = r)}
      settingsCovers
      deferFocus={settings.deferFocus}
      chromeOpacity={settings.treeOpacity}
      notice={notice}
      emptyState={desktop ? undefined : mobileEmpty}
      controls={(c) => (tree = c)}
    />
  );

  const shortcuts = desktop ? createShortcuts() : null;
  const paletteOpen = signal(false);
  let tree: TreeControls | undefined;
  const commands = appCommands({ selected, session, online, canContinue, dockOpen, dockMode, setDock, settings, toggleSettings, canCreate: () => canCreate(machines()), startNewSession, stopTurn, resume, deleteTarget, tree: () => tree, palette: paletteOpen });
  if (shortcuts) bindCommands(commands, shortcuts);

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
                  flow={mainFlow}
                  composer={({ compact, height }) => renderComposer(compact, height)}
                  workerHeader={({ onBack }) => renderWorkerHeader(onBack)}
                  workerFlow={workerFlow}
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
    <DesktopLayout
      prefs={prefs}
      settings={settings}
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
          paneOpacity={settings.navOpacity}
          translucent={translucent}
          connection={renderConnection}
          agents={renderAgents}
          workflows={renderWorkflows}
          notify={notify ?? undefined}
          update={update}
          shortcuts={{ table: shortcuts!, label: (id) => commands[id].label() }}
        />
      )}
      header={renderHeader}
      flow={mainFlow}
      panel={() =>
        isDraft() || !dockOpen() ? null : (
          <DockPanel
            mode={dockMode}
            onMode={(mode) => setDock(true, mode)}
            width={() => dockWidth(dockWant(), threadRow())}
            max={() => dockMax(threadRow())}
            onWidth={(want) => dockWant.set(dockWidth(want, threadRow()))}
            body={renderPanel}
            onClose={() => setDock(false, dockMode())}
          />
        )
      }
      composer={() => renderComposer()}
      dialog={() => (
        <>
          <DeleteDialog target={deleteTarget} online={machineOnline} onConfirm={deleteSession} onClose={() => deleteTarget.set(null)} />
          <CommandPalette open={paletteOpen} commands={commands} shortcuts={shortcuts!} onClose={() => paletteOpen.set(false)} />
        </>
      )}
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
      ref={(w) => {
        window = w;
        mainWindow.set(w);
      }}
    >
      <App prefs={prefs} />
    </Window>
  );
});
