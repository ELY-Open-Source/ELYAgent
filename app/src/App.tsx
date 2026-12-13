import { cleanup, computed, effect, mount, setAccessibilityFocus, signal, Text, View, type ViewRef } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { caret, Composer } from "./composer/Composer";
import { Flow } from "./flow/Flow";
import { CONTINUE } from "./flow/model";
import type { ThreadView } from "./net/core";
import { machineCatalogs } from "./net/catalog";
import { connectMachines } from "./net/machines";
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
import { newDraft } from "./session/draft";
import { backShareId, folderName, titleShareId } from "./session/model";
import { NewSession } from "./session/NewSession";
import { ThreadHeader } from "./session/ThreadHeader";
import { AgentsPage } from "./settings/AgentsPage";
import { ConnectionPage } from "./settings/ConnectionPage";
import { PrefsStore } from "./settings/prefs";
import { createSettingsNav, SETTINGS_SHARE, SettingsPane, SettingsSidebar } from "./settings/Settings";
import { WorkflowsPage } from "./settings/WorkflowsPage";
import { trayIcon } from "./tray/icon";
import { isSelected, selectionExists, type ThreadSelection } from "./tree/model";
import { SessionTree } from "./tree/SessionTree";
import { StatusDot } from "./ui/kit";
import { space, type } from "./ui/tokens";

const SIDEBAR = 280;
const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;
/** What starts Core on this machine. */
const START = "ely up";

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
  const followups = new FollowupStore();
  const prefs = new PrefsStore();
  void prefs.restore();
  let settingsBtnRef: ViewRef | undefined;
  const settings = createSettingsNav({ onEscape: () => closeSettings(true) });

  const nav = signal<NavState | null>(null);
  const selected = () => nav()?.selection ?? null;
  const view = signal<ThreadView | null>(null);
  const flying = signal<string | null>(null);
  const flowArea = signal({ width: 0, height: 0 });
  let navSeq = 0;
  let watchedMachine: string | null = null;

  const { local: localCore, coreFor, machines, refresh: refreshMachines } = connectMachines((id) => {
    followups.clearMachine(id);
    catalogs.drop(id);
  });
  const draft = newDraft(machines, () => selected() === null);
  const activeMachineId = () => selected()?.machine ?? draft.machine()?.id ?? null;
  const catalogs = machineCatalogs(coreFor, activeMachineId);
  const input = caret();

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

  const listDirs = (path: string | null) => {
    const id = draft.machine()?.id;
    const core = coreFor(id);
    if (!core) return Promise.reject(new Error(`machine ${id ?? "none"} offline`));
    return core.call("dirs.list", { path });
  };

  const closeSettings = (restoreFocus: boolean) => {
    settings.close(
      restoreFocus
        ? () => {
            if (settingsBtnRef) {
              settingsBtnRef.focus();
              setAccessibilityFocus(settingsBtnRef);
            }
          }
        : undefined,
    );
  };

  const toggleSettings = () => {
    if (settings.wanted()) {
      closeSettings(true);
    } else {
      settings.show();
    }
  };

  const leave = () => {
    nav.set(null);
    view.set(null);
    flying.set(null);
    draft.reset();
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
    closeSettings(false);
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
    const created = await draft.create(text, catalogs.catalog(), (machine, req) => {
      const core = coreFor(machine);
      return core ? core.create(req) : Promise.reject(new Error(`machine ${machine} offline`));
    });
    if (created.current && created.live) pick({ machine: created.machine, session: created.session.id, thread: "main" });
    return created.session;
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

  const localOnline = () => localCore.state() === "open" && localCore.listed();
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
  const checkLink = () => {
    if (!localOnline()) return;
    const seq = ++linkSeq;
    void localCore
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
  const getLink = () => localCore.call("link.get");
  const setLink = (choice: LinkChoice) => localCore.call("link.set", choice);

  const listAgentsFor = (machineId: string, catalogId?: string) => {
    if (!catalogId) return catalogs.fetchAgents(machineId);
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
      return { workflows: await catalogs.fetchWorkflows(machineId) };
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
      return { workflows: await catalogs.fetchWorkflows(machineId) };
    } catch (e) {
      console.error(`app: workflows.list after delete failed for ${machineId}: ${e}`);
      return { workflows: null, listError: e };
    }
  };

  const switchGoal = (on: boolean) => {
    const current = selected();
    if (!current) {
      draft.goal(on);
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
    if (state === "open") {
      if (!tailscaleExpired()) return null;
      return (
        <View
          testID="conn-tailscale-expired"
          role="button"
          focusable
          accessibilityLabel={t("conn.tailscale_expired")}
          onPress={() => {
            if (settings.wanted()) {
              settings.select("connection");
            } else {
              settings.show("connection");
            }
          }}
        >
          <Text class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
            {t("conn.tailscale_expired")}
          </Text>
        </View>
      );
    }
    return <StatusDot testID="conn" label={t(WAITING[state as keyof typeof WAITING])} variant="busy" />;
  };

  return (
    <View testID="main" class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: SIDEBAR, paddingHorizontal: space(2), paddingVertical: space(4) }}>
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
            <SessionTree
              machines={machines}
              selected={selected}
              onSelect={pickFromTree}
              onNew={(at) => {
                closeSettings(false);
                const open = selected();
                const dir = session()?.dir;
                const from = at ?? (open && dir ? { machine: open.machine, dir } : null);
                leave();
                if (from) draft.seed(from.machine, from.dir);
                input.focus();
              }}
              onSettings={toggleSettings}
              settingsOpen={settings.wanted}
              settingsRef={(r) => (settingsBtnRef = r)}
              settingsShare={SETTINGS_SHARE}
              settingsScale={settings.returnScale}
              chromeOpacity={settings.treeOpacity}
              flying={flying}
              notice={notice}
            />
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
              connection={() => (
                <ConnectionPage
                  online={localOnline}
                  onGet={getLink}
                  onSet={setLink}
                  onLinked={refreshMachines}
                  onStatus={syncLinkStatus}
                />
              )}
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
                  onListWorkflows={catalogs.fetchWorkflows}
                  onListAgents={(id) => listAgentsFor(id)}
                  onSave={saveWorkflowFor}
                  onDelete={deleteWorkflowFor}
                />
              )}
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
            {isDraft() ? null : (
              <FloatPanel
                area={flowArea}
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
            )}
          </View>
          {showComposer() ? (
            <Composer
              sessionKey={() => selected()?.session ?? `new:${draft.current().rev}`}
              locked={() => selected() !== null}
              status={status}
              goal={() => (selected() ? (session()?.goal ?? false) : draft.current().goal)}
              swarm={() => (selected() ? session()?.workflow != null : draft.current().swarm)}
              agent={() => (selected() ? (session()?.agent ?? null) : draft.current().agent)}
              model={() => (selected() ? (session()?.model ?? null) : draft.current().model)}
              workflow={() => (selected() ? (session()?.workflow ?? null) : draft.current().workflow)}
              agents={catalogs.agents}
              workflows={catalogs.workflows}
              online={online}
              canSubmit={() => selected() !== null || draft.ready(catalogs.catalog())}
              onSend={sendMessage}
              onStop={stopTurn}
              onGoal={switchGoal}
              onSwarm={(swarm) => draft.edit({ swarm })}
              onAgent={(agent, model) => draft.edit({ agent, model })}
              onWorkflow={(workflow) => draft.edit({ workflow })}
              onRefresh={catalogs.refresh}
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
              error={() => (isDraft() ? draft.current().error : null)}
              inputRef={input.ref}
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
