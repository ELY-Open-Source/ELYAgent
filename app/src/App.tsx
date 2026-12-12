import { cleanup, computed, effect, mount, signal, Text, View } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Composer } from "./composer/Composer";
import { Flow } from "./flow/Flow";
import { CONTINUE } from "./flow/model";
import { Core, local, type ThreadView } from "./net/core";
import type { AgentInfo } from "./protocol/AgentInfo";
import type { Workflow } from "./protocol/Workflow";
import { trayIcon } from "./tray/icon";
import { selectionExists, type MachineSessions, type ThreadSelection } from "./tree/model";
import { SessionTree } from "./tree/SessionTree";
import { StatusDot } from "./ui/kit";
import { space, type } from "./ui/tokens";

const SIDEBAR = 280;
const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;
/** What starts Core on this machine. */
const START = "ely up";

type Draft = {
  goal: boolean;
  swarm: boolean;
  agent: string | null;
  model: string | null;
  workflow: string | null;
  rev: number;
};

const freshDraft = (rev: number): Draft => ({ goal: false, swarm: false, agent: null, model: null, workflow: null, rev });

let window: WindowRef | undefined;
const show = () => window?.focus();

function App() {
  const core = new Core(local);
  core.run();
  cleanup(() => core.close());
  const selected = signal<ThreadSelection | null>(null);
  const view = signal<ThreadView | null>(null);
  const agents = signal<AgentInfo[]>([]);
  const workflows = signal<Workflow[]>([]);
  const draft = signal<Draft>(freshDraft(0));
  let catalogSeq = 0;

  const refreshCatalogs = () => {
    if (!core.listed()) return;
    const seq = ++catalogSeq;
    core.call("agents.list", {}).then(
      (res) => {
        if (seq === catalogSeq) agents.set(res.agents);
      },
      (e) => console.error(`app: agents.list failed: ${e}`),
    );
    core.call("workflows.list").then(
      (res) => {
        if (seq === catalogSeq) workflows.set(res);
      },
      (e) => console.error(`app: workflows.list failed: ${e}`),
    );
  };

  effect(() => {
    if (!core.listed()) {
      ++catalogSeq;
      return;
    }
    refreshCatalogs();
  });

  const machines = (): MachineSessions[] => [
    {
      machine: { id: "local", name: "local", online: core.state() === "open" && core.listed() },
      sessions: core.sessions(),
    },
  ];
  const leave = () => {
    selected.set(null);
    view.set(null);
    draft.set(freshDraft(draft().rev + 1));
    core.leave();
  };
  effect(() => {
    const current = selected();
    if (current && core.listed() && !selectionExists(machines(), current)) leave();
  });
  effect(() =>
    Tray.set({
      icon: trayIcon(core.listed(), core.sessions()),
      tooltip: t("app.name"),
      menu: [
        { label: t("tray.open"), onSelect: show },
        { label: t("tray.quit"), role: "quit" },
      ],
      onClick: show,
    }),
  );
  cleanup(() => Tray.set(null));
  const pick = (next: ThreadSelection) => {
    selected.set(next);
    view.set(core.watch(next.session, next.thread));
  };
  const session = () => {
    const current = selected();
    if (!current) return null;
    return core.sessions().find((s) => s.id === current.session) ?? null;
  };
  const status = () => {
    const current = selected();
    if (!current || current.thread !== "main") return null;
    return session()?.status ?? null;
  };
  const online = () => core.state() === "open" && core.listed();
  const showComposer = computed(() => selected() === null || selected()!.thread === "main");
  const resume = () => {
    const current = selected();
    if (!current) return;
    core.call("session.send", { session: current.session, text: CONTINUE }).catch((e) => console.error(`app: sending Continue to ${current.session} failed: ${e}`));
  };
  const flow = () => {
    const current = view();
    if (!current) return null;
    return (
      <Flow
        events={current.events}
        status={status}
        onOpen={(role) => pick({ ...selected()!, thread: role })}
        online={online}
        onContinue={resume}
        onOlder={() => core.older(current)}
        more={() => !current.complete()}
      />
    );
  };
  const sendMessage = (text: string) => {
    const id = selected()?.session;
    if (!id) return Promise.reject(new Error("no session selected"));
    return core.call("session.send", { session: id, text });
  };
  const stopTurn = () => {
    const id = selected()?.session;
    if (!id) return Promise.reject(new Error("no session selected"));
    return core.call("session.stop", { session: id });
  };
  const switchGoal = (on: boolean) => {
    const id = selected()?.session;
    if (!id) {
      draft.set({ ...draft(), goal: on });
      return;
    }
    return core.call("session.goal", { session: id, on });
  };
  const notice = () => {
    const state = core.state();
    if (state === "unreachable") {
      return (
        <Text testID="conn" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: space(5) }}>
          {t("conn.unreachable", { command: START })}
        </Text>
      );
    }
    if (state === "open") return null;
    return <StatusDot testID="conn" label={t(WAITING[state as keyof typeof WAITING])} variant="busy" />;
  };
  return (
    <View testID="main" class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: SIDEBAR, padding: space(4) }}>
        <SessionTree machines={machines} selected={selected} onSelect={pick} onNew={leave} notice={notice} />
      </View>
      <View testID="thread" class="flex-1">
        <View class="flex-1">{flow()}</View>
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
            agents={agents}
            workflows={workflows}
            online={online}
            canSubmit={() => selected() !== null}
            onSend={sendMessage}
            onStop={stopTurn}
            onGoal={switchGoal}
            onSwarm={(on) => draft.set({ ...draft(), swarm: on })}
            onAgent={(a, m) => draft.set({ ...draft(), agent: a, model: m })}
            onWorkflow={(w) => draft.set({ ...draft(), workflow: w })}
            onRefresh={refreshCatalogs}
          />
        ) : null}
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
