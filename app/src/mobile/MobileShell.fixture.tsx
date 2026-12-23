import { batch, cleanup, host, keyboardFrame, mount, Scroll, signal, Text, View } from "nsh";
import { BackHandler, type BackProgressEvent } from "nsh/mobile";
import { Approval } from "../composer/Approval";
import { Composer } from "../composer/Composer";
import { createComposerState } from "../composer/state";
import { cachedLevelsFor } from "../composer/model";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Session } from "../protocol/Session";
import { folderName } from "../session/model";
import { NewSession } from "../session/NewSession";
import { ThreadHeader } from "../session/ThreadHeader";
import { PrefsStore } from "../settings/prefs";
import { SettingsPane } from "../settings/Settings";
import { createSettingsNav, SettingsSidebar, type SettingsTab } from "../settings/SettingsNav";
import type { Permission } from "../protocol/Permission";
import type { Queued } from "../protocol/Queued";
import type { MachineSessions, ThreadSelection } from "../tree/model";
import { SessionTree } from "../tree/SessionTree";
import { MobileShell } from "./MobileShell";
import { WorkerStrip } from "./WorkerStrip";

const LONG_ROLES = Array.from({ length: 8 }, (_, i) => ({
  role: { name: `migration-compatibility-reviewer-${i + 1}`, agent: "claude", model: null },
}));

const SESSIONS: Session[] = [
  {
    id: "s1",
    title: "Ship phone UI",
    dir: "/work/ely",
    agent: "claude",
    model: null,
    workflow: "ely",
    goal: false,
    progress: null,
    status: "waiting",
    created: 1000,
    active: 3000,
    rev: 1,
    workers: [{ role: { name: "reviewer", agent: "claude", model: null } }],
  },
  {
    id: "s2",
    title: "Narrow title stays visible",
    dir: "/work/extremely-long-repository-folder-name-that-would-crowd-narrow-screens",
    agent: "claude",
    model: null,
    workflow: null,
    goal: false,
    progress: null,
    status: "waiting",
    created: 1000,
    active: 2000,
    rev: 1,
    workers: [],
  },
  {
    id: "s3",
    title: "Many workers running",
    dir: "/work/swarm",
    agent: "claude",
    model: null,
    workflow: "big",
    goal: false,
    progress: null,
    status: "running",
    created: 1000,
    active: 1500,
    rev: 1,
    workers: LONG_ROLES,
  },
];

const MACHINES: MachineSessions[] = [
  { machine: { id: "m1", name: "MacBook", online: true }, sessions: SESSIONS },
];

const DRAFT_AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  },
];

const DRAFT_CATALOG: AgentCatalog = {
  models: [{ id: "opus", name: "Opus" }],
  current: "opus",
  levels: [
    { id: "low", name: "Low" },
    { id: "xhigh", name: "Extra High" },
  ],
};

type BackCmd = { kind: "progress"; event: BackProgressEvent } | { kind: "press" };

function createTestBack() {
  const pressListeners: (() => boolean | void)[] = [];
  const progressListeners: ((e: BackProgressEvent) => void)[] = [];

  const on = ((event: "press" | "progress", listener: any) => {
    const offNative = BackHandler.on(event as any, listener);
    const list = event === "press" ? pressListeners : progressListeners;
    list.push(listener);
    return () => {
      offNative();
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    };
  }) as typeof BackHandler.on;

  const stopHost = host.on("back", (raw) => {
    const cmd = raw as BackCmd;
    if (cmd.kind === "progress") {
      for (let i = progressListeners.length - 1; i >= 0; i -= 1) progressListeners[i](cmd.event);
    } else {
      for (let i = pressListeners.length - 1; i >= 0; i -= 1) {
        if (pressListeners[i]() === true) break;
      }
    }
  });
  cleanup(stopHost);

  return { on };
}

function Fixture() {
  const prefs = new PrefsStore();
  const settings = createSettingsNav();
  const back = createTestBack();
  const composerState = createComposerState();
  const selected = signal<ThreadSelection | null>(null);
  const mainSeq = signal(0);
  const workerSeq = signal(0);
  const detailOpen = signal(false);
  const settingsPageOpen = signal(false);
  const leaves = signal(0);
  const sends = signal(0);
  const kbOverride = signal<number | null>(null);
  const connects = signal(0);
  const offsetsLine = signal("");
  const draftMode = signal(false);
  const longDraft = signal(false);
  const draftSwarm = signal(false);
  const draftDir = signal("/work/transactions");
  const draftLevel = signal<string | null>(null);
  const draftMachine = signal<string | null>("m1");
  const draftMachines = () =>
    draftMode()
      ? [
          { machine: { id: "m1", name: longDraft() ? "Workstation-in-the-north-lab-rack" : "Workstation", online: true }, sessions: SESSIONS },
          { machine: { id: "m2", name: longDraft() ? "Mac-M4-Max-in-the-design-studio" : "Mac-M4", online: true }, sessions: [] },
        ]
      : MACHINES;

  let holdSend = false;
  const pendingSends: (() => void)[] = [];
  let readOffsets: (() => Promise<{ detail: number; worker: number; dir: number; page: number; detailCover: number; detailShown: number; pageShown: number; dirShown: number; dirCover: number }>) | null = null;
  let offsetSeq = 0;

  cleanup(host.on("keyboard", (h) => kbOverride.set(typeof h === "number" ? h : null)));
  cleanup(host.on("draft-level-mode", (v) => draftMode.set(Boolean(v))));
  const queued = signal<Queued[]>([]);
  const failure = signal<string | null>(null);
  const asking = signal(false);
  const permission = signal<Permission>("auto");
  cleanup(host.on("ask", (v) => asking.set(Boolean(v))));
  cleanup(
    host.on("long-draft", () => {
      longDraft.set(true);
      draftDir.set("/work/an-extremely-long-repository-folder-name-for-transactions");
    }),
  );
  cleanup(host.on("queue", (n) => queued.set(Array.from({ length: Number(n) }, (_, i) => ({ id: `q${i}`, text: `queued message ${i}` })))));
  cleanup(host.on("error", (v) => failure.set(typeof v === "string" ? v : null)));
  cleanup(
    host.on("open-connection", () => {
      if (settings.wanted()) settings.select("connection");
      else settings.show("connection");
      settingsPageOpen.set(true);
    }),
  );
  cleanup(host.on("hold-send", (v) => (holdSend = Boolean(v))));
  cleanup(
    host.on("release-send", () => {
      while (pendingSends.length) pendingSends.shift()!();
    }),
  );
  cleanup(
    host.on("read-offsets", () => {
      if (!readOffsets) return;
      const seq = ++offsetSeq;
      void readOffsets().then((vals) => offsetsLine.set(`offsets:${seq}:${JSON.stringify(vals)}`));
    }),
  );

  const kb = () => kbOverride() ?? keyboardFrame().height;

  const session = () => {
    const cur = selected();
    return cur ? (SESSIONS.find((s) => s.id === cur.session) ?? null) : null;
  };
  const isDraft = () => selected() === null;
  const isWorker = () => {
    const cur = selected();
    return cur !== null && cur.thread !== "main";
  };

  const openMain = (next: ThreadSelection) => {
    batch(() => {
      selected.set(next);
      mainSeq.set(mainSeq() + 1);
      detailOpen.set(true);
    });
  };

  const openWorker = (role: string) => {
    const cur = selected();
    if (!cur) return;
    batch(() => {
      selected.set({ ...cur, thread: role });
      workerSeq.set(workerSeq() + 1);
    });
  };

  const onDetailBack = () => {
    batch(() => {
      selected.set(null);
      detailOpen.set(false);
      leaves.set(leaves() + 1);
    });
  };

  const onWorkerBack = () => {
    const cur = selected();
    if (cur && cur.thread !== "main") selected.set({ ...cur, thread: "main" });
  };

  return (
    <View class="flex-1" style={{ position: "relative" }}>
      <MobileShell
      detailOpen={detailOpen}
      isDraft={isDraft}
      isWorker={isWorker}
      showComposer={() => true}
      settings={settings}
      settingsPageOpen={settingsPageOpen}
      keyboardHeight={kb}
      back={back}
      onDebugOffsets={(reader) => (readOffsets = reader)}
      onDetailBack={onDetailBack}
      onWorkerBack={onWorkerBack}
      onSettingsClose={(fromSwipe) => {
        settingsPageOpen.set(false);
        settings.close(undefined, Boolean(fromSwipe));
      }}
      onSettingsPageOpen={(tab: SettingsTab) => {
        settings.select(tab);
        settingsPageOpen.set(true);
      }}
      onSettingsPageBack={() => settingsPageOpen.set(false)}
      list={() => (
        <SessionTree
          machines={() => MACHINES}
          selected={selected}
          onSelect={openMain}
          onNew={() => {
            batch(() => {
              selected.set(null);
              mainSeq.set(mainSeq() + 1);
              detailOpen.set(true);
            });
          }}
          onSettings={() => {
            settingsPageOpen.set(false);
            settings.show();
          }}
          settingsOpen={settings.wanted}
          settingsCovers
          chromeOpacity={settings.treeOpacity}
          notice={() => <Text testID="leave-count">{`leaves:${leaves()} sends:${sends()}`}</Text>}
        />
      )}
      header={({ onBack }) => (
        <ThreadHeader
          transitionKey={() => {
            const cur = selected();
            return cur ? `${cur.machine}:${cur.session}:main:${mainSeq()}` : `new:${mainSeq()}`;
          }}
          draft={isDraft}
          title={() => (selected() ? (session()?.title ?? "") : "New session")}
          folder={() => (selected() && session() ? folderName(session()!.dir) : null)}
          parentTitle={() => null}
          showBack={() => true}
          onBack={onBack}
        />
      )}
      workerBar={() => (
        <WorkerStrip
          workers={() => session()?.workers ?? []}
          online={() => true}
          onOpen={openWorker}
        />
      )}
      flow={() =>
        selected() ? (
          <View testID="mock-flow" style={{ flex: 1, position: "relative" }}>
            <View testID="detail-edge-probe" style={{ position: "absolute", left: 0, top: 120, width: 16, height: 120, zIndex: 10 }} />
            <Scroll testID="main-scroll" style={{ flex: 1 }} contentStyle={{ paddingHorizontal: 24, gap: 12 }}>
              <Text testID="main-marker">{`main-session:${selected()!.session} sends:${sends()}`}</Text>
              {Array.from({ length: 12 }, (_, i) => (
                <Text testID={`main-msg-${i}`}>{`main message ${i}`}</Text>
              ))}
            </Scroll>
          </View>
        ) : null
      }
      composer={({ compact, height }) => (
        <Composer
          height={height}
          queue={queued}
          onQueue={async () => {}}
          error={failure}
          sessionKey={() => {
            const cur = selected();
            return cur ? `${cur.machine}:${cur.session}` : `new:${mainSeq()}`;
          }}
          state={composerState}
          compact={compact}
          locked={() => selected() !== null}
          status={() => session()?.status ?? null}
          goal={() => session()?.goal ?? false}
          swarm={() => (selected() ? session()?.workflow != null : draftSwarm())}
          onSwarm={(on) => draftSwarm.set(on)}
          agent={() => session()?.agent ?? "claude"}
          model={() => (selected() ? (session()?.model ?? null) : draftMode() ? "opus" : null)}
          level={() => (selected() ? null : draftLevel())}
          levels={(agent, model) => (!selected() && draftMode() && agent === "claude" ? cachedLevelsFor(DRAFT_CATALOG, model) : [])}
          workflow={() => session()?.workflow ?? null}
          agents={() => (draftMode() ? DRAFT_AGENTS : [])}
          workflows={() => (longDraft() ? [{ name: "migration-compatibility-review-pipeline", roles: [], prompt: "", default: true, builtin: false }] : [])}
          permission={permission}
          onPermission={(p) => permission.set(p)}
          files={async (q) => ({ entries: Array.from({ length: 12 }, (_, i) => ({ path: `src/${q}${i}.rs`, dir: false, changed: false })), truncated: false })}
          commands={() => [{ name: "review", description: "Review the changes" }]}
          asking={asking}
          approval={(room, compact, badges) => (
            <Approval
              asks={() => [{ id: "a", request: { tool: { id: "t", title: "Run a build", kind: "execute", input: { command: "cargo build" } }, options: [{ id: "y", name: "Allow", kind: "allow_once" }] } }]}
              room={room}
              compact={compact}
              badges={badges}
              online={() => true}
              running={() => true}
              answered={() => ({ pending: false, failure: null })}
              onChoose={() => Promise.resolve()}
              onStop={() => Promise.resolve()}
            />
          )}
          online={() => true}
          onSend={async () => {
            sends.set(sends() + 1);
            if (holdSend) {
              await new Promise<void>((resolve) => pendingSends.push(resolve));
            }
          }}
          onStop={async () => {}}
          onGoal={() => {}}
          onLevel={(lvl) => draftLevel.set(lvl)}
          lead={() =>
            isDraft() && draftMode() ? (
              <NewSession
                machines={draftMachines}
                machine={draftMachine}
                dir={draftDir}
                online={() => true}
                busy={() => false}
                onMachine={(id) => draftMachine.set(id)}
                onDir={(dir) => draftDir.set(dir)}
                list={async () => ({ path: draftDir(), parent: "/work", dirs: [], unlisted: null })}
              />
            ) : null
          }
        />
      )}
      workerHeader={({ onBack }) => (
        <ThreadHeader
          transitionKey={() => {
            const cur = selected();
            return cur ? `${cur.machine}:${cur.session}:${cur.thread}:${workerSeq()}` : "worker:none";
          }}
          draft={() => false}
          title={() => selected()?.thread ?? ""}
          folder={() => null}
          parentTitle={() => session()?.title ?? ""}
          showBack={() => false}
          focusOnMount
          onBack={onBack}
        />
      )}
      workerFlow={() => (
        <View testID="mock-worker-flow" style={{ flex: 1, position: "relative", paddingHorizontal: 24 }}>
          <View testID="worker-edge-probe" style={{ position: "absolute", left: 0, top: 120, width: 16, height: 120, zIndex: 10 }} />
          <Text testID="worker-marker">{`thread:${selected()?.thread ?? ""}`}</Text>
        </View>
      )}
      hasWorkers={() => (session()?.workers?.length ?? 0) > 0}
      panel={(m) => <Text testID={`drawer-${m}`}>{`${m} ready`}</Text>}
      settingsDir={({ onOpenPage }) => (
        <View style={{ flex: 1, position: "relative" }}>
          <View testID="dir-edge-probe" style={{ position: "absolute", left: -12, top: 240, width: 16, height: 120, zIndex: 10 }} />
          <SettingsSidebar
            active={() => settings.wanted() && !settingsPageOpen()}
            tab={settings.tab}
            onSelect={onOpenPage}
            onClose={() => {
              settingsPageOpen.set(false);
              settings.close();
            }}
            chromeOpacity={settings.navOpacity}
            showSelection={false}
          />
        </View>
      )}
      settingsPage={({ onBack }) => (
        <SettingsPane
          prefs={prefs}
          machines={() => MACHINES.map((m) => m.machine)}
          tab={settings.tab}
          onBack={onBack}
          connection={() => (
            <View testID="mock-conn-page" style={{ minHeight: 240, position: "relative" }}>
              <View testID="page-edge-probe" style={{ position: "absolute", left: -24, top: 80, width: 16, height: 120 }} />
              <Text>Connection slot</Text>
              <View testID="mock-connect" role="button" onPress={() => connects.set(connects() + 1)} style={{ height: 40 }}>
                <Text>{`connects:${connects()}`}</Text>
              </View>
            </View>
          )}
        />
      )}
    />
      {offsetsLine() ? (
        <Text testID="offsets-readout" style={{ position: "absolute", top: 0, left: 0, opacity: 0, pointerEvents: "none" }}>
          {offsetsLine()}
        </Text>
      ) : null}
    </View>
  );
}

mount(() => <Fixture />);
