import { batch, cleanup, host, keyboardFrame, mount, Scroll, signal, Text, View } from "nsh";
import { BackHandler, type BackProgressEvent } from "nsh/mobile";
import { Composer, createComposerState } from "../composer/Composer";
import { cachedLevelsFor } from "../composer/model";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Catalog as AgentCatalog } from "../protocol/Catalog";
import type { Session } from "../protocol/Session";
import { folderName, titleShareId } from "../session/model";
import { NewSession } from "../session/NewSession";
import { ThreadHeader } from "../session/ThreadHeader";
import { PrefsStore } from "../settings/prefs";
import { createSettingsNav, SETTINGS_SHARE, SettingsPane, SettingsSidebar, type SettingsTab } from "../settings/Settings";
import type { MachineSessions, ThreadSelection } from "../tree/model";
import { SessionTree } from "../tree/SessionTree";
import { type } from "../ui/tokens";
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
  const mainShare = signal<string | null>(null);
  const mainFont = signal<number>(type.title.size);
  const mainSeq = signal(0);
  const workerShare = signal<string | null>(null);
  const workerSeq = signal(0);
  const flying = signal<string | null>(null);
  const detailOpen = signal(false);
  const settingsPageOpen = signal(false);
  const leaves = signal(0);
  const sends = signal(0);
  const kbOverride = signal<number | null>(null);
  const offsetsLine = signal("");
  const draftMode = signal(false);
  const draftDir = signal("/work/transactions");
  const draftLevel = signal<string | null>(null);
  const draftMachine = signal<string | null>("m1");
  const draftMachines = () =>
    draftMode()
      ? [
          { machine: { id: "m1", name: "Workstation", online: true }, sessions: SESSIONS },
          { machine: { id: "m2", name: "Mac-M4", online: true }, sessions: [] },
        ]
      : MACHINES;

  let holdSend = false;
  const pendingSends: (() => void)[] = [];
  let readOffsets: (() => Promise<{ detail: number; worker: number; dir: number; page: number }>) | null = null;
  let offsetSeq = 0;

  cleanup(host.on("keyboard", (h) => kbOverride.set(typeof h === "number" ? h : null)));
  cleanup(host.on("draft-level-mode", (v) => draftMode.set(Boolean(v))));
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

  const openMain = (next: ThreadSelection, shareKey: string | null, fontSize: number) => {
    batch(() => {
      selected.set(next);
      mainShare.set(shareKey);
      mainFont.set(fontSize);
      mainSeq.set(mainSeq() + 1);
      workerShare.set(null);
      detailOpen.set(true);
    });
  };

  const openWorker = (role: string, shareKey: string | null) => {
    const cur = selected();
    if (!cur) return;
    batch(() => {
      selected.set({ ...cur, thread: role });
      workerShare.set(shareKey);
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
    if (cur && cur.thread !== "main") {
      batch(() => {
        selected.set({ ...cur, thread: "main" });
        workerShare.set(null);
      });
    }
  };

  return (
    <View class="flex-1" style={{ position: "relative" }}>
      <MobileShell
      detailOpen={detailOpen}
      isDraft={isDraft}
      isWorker={isWorker}
      workerHasShare={() => Boolean(workerShare())}
      showComposer={() => true}
      flying={flying}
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
      list={({ settingsRevealed }) => (
        <SessionTree
          machines={() => MACHINES}
          selected={selected}
          onSelect={(next) => openMain(next, titleShareId(next.machine, next.session, next.thread), type.body.size)}
          onNew={() => {
            batch(() => {
              selected.set(null);
              mainShare.set(null);
              mainSeq.set(mainSeq() + 1);
              detailOpen.set(true);
            });
          }}
          onSettings={() => {
            settingsPageOpen.set(false);
            settings.show();
          }}
          settingsOpen={settings.wanted}
          settingsRevealed={settingsRevealed}
          settingsShare={SETTINGS_SHARE}
          settingsScale={settings.returnScale}
          chromeOpacity={settings.treeOpacity}
          flying={flying}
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
          shareKey={mainShare}
          originFontSize={mainFont}
          title={() => (selected() ? (session()?.title ?? "") : "New session")}
          folder={() => (selected() && session() ? folderName(session()!.dir) : null)}
          parentTitle={() => null}
          backShareKey={() => null}
          showBack={() => true}
          onBack={onBack}
          onFlying={(k) => flying.set(k)}
        />
      )}
      workerBar={() => (
        <WorkerStrip
          machine={() => selected()?.machine ?? null}
          session={() => selected()?.session ?? null}
          workers={() => session()?.workers ?? []}
          activeWorker={() => (isWorker() ? selected()!.thread : null)}
          online={() => true}
          onOpen={(role, shareKey) => openWorker(role, shareKey)}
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
      composer={({ compact }) => (
        <Composer
          sessionKey={() => {
            const cur = selected();
            return cur ? `${cur.machine}:${cur.session}` : `new:${mainSeq()}`;
          }}
          state={composerState}
          compact={compact}
          locked={() => selected() !== null}
          status={() => session()?.status ?? null}
          goal={() => session()?.goal ?? false}
          swarm={() => session()?.workflow != null}
          agent={() => session()?.agent ?? "claude"}
          model={() => (selected() ? (session()?.model ?? null) : draftMode() ? "opus" : null)}
          level={() => (selected() ? null : draftLevel())}
          levels={(agent, model) => (!selected() && draftMode() && agent === "claude" ? cachedLevelsFor(DRAFT_CATALOG, model) : [])}
          workflow={() => session()?.workflow ?? null}
          agents={() => (draftMode() ? DRAFT_AGENTS : [])}
          workflows={() => []}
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
          shareKey={workerShare}
          originFontSize={() => type.small.size}
          title={() => selected()?.thread ?? ""}
          folder={() => null}
          parentTitle={() => session()?.title ?? ""}
          backShareKey={() => null}
          showBack={() => false}
          focusOnMount
          onBack={onBack}
          onFlying={(k) => flying.set(k)}
        />
      )}
      workerFlow={() => (
        <View testID="mock-worker-flow" style={{ flex: 1, position: "relative", paddingHorizontal: 24 }}>
          <View testID="worker-edge-probe" style={{ position: "absolute", left: 0, top: 120, width: 16, height: 120, zIndex: 10 }} />
          <Text testID="worker-marker">{`thread:${selected()?.thread ?? ""}`}</Text>
        </View>
      )}
      followup={() => <Text testID="drawer-followup">Follow-up ready</Text>}
      files={() => <Text testID="drawer-files">Files ready</Text>}
      settingsDir={({ pageShare, pageReturnScale, returningTab, onOpenPage }) => (
        <View style={{ flex: 1, position: "relative" }}>
          <View testID="dir-edge-probe" style={{ position: "absolute", left: -12, top: 240, width: 16, height: 120, zIndex: 10 }} />
          <SettingsSidebar
            active={() => settings.wanted() && !settingsPageOpen()}
            covered={() => settings.wanted() && settingsPageOpen()}
            tab={settings.tab}
            onSelect={onOpenPage}
            onClose={() => {
              settingsPageOpen.set(false);
              settings.close();
            }}
            chromeOpacity={settings.navOpacity}
            titleScale={settings.titleScale}
            showSelection={false}
            pageShare={pageShare}
            pageReturnScale={pageReturnScale}
            returningTab={returningTab}
          />
        </View>
      )}
      settingsPage={({ onBack, titleShare, titleScale, contentOpacity }) => (
        <SettingsPane
          prefs={prefs}
          machines={() => MACHINES.map((m) => m.machine)}
          tab={settings.tab}
          onBack={onBack}
          titleShare={titleShare}
          titleScale={titleScale}
          contentOpacity={contentOpacity}
          connection={() => (
            <View testID="mock-conn-page" style={{ minHeight: 240, position: "relative" }}>
              <View testID="page-edge-probe" style={{ position: "absolute", left: -24, top: 80, width: 16, height: 120 }} />
              <Text>Connection slot</Text>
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
