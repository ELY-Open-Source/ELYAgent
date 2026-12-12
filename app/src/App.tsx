import { cleanup, effect, mount, signal, Text, View } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Flow } from "./flow/Flow";
import { CONTINUE } from "./flow/model";
import { Core, local, type ThreadView } from "./net/core";
import { trayIcon } from "./tray/icon";
import { selectionExists, type MachineSessions, type ThreadSelection } from "./tree/model";
import { SessionTree } from "./tree/SessionTree";
import { StatusDot } from "./ui/kit";
import { space, type } from "./ui/tokens";

const SIDEBAR = 280;
const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;
/** What starts Core on this machine. */
const START = "ely up";

let window: WindowRef | undefined;
const show = () => window?.focus();

function App() {
  const core = new Core(local);
  core.run();
  cleanup(() => core.close());
  const selected = signal<ThreadSelection | null>(null);
  const view = signal<ThreadView | null>(null);
  const machines = (): MachineSessions[] => [
    {
      machine: { id: "local", name: "local", online: core.state() === "open" && core.listed() },
      sessions: core.sessions(),
    },
  ];
  const leave = () => {
    selected.set(null);
    view.set(null);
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
  const status = () => {
    const current = selected();
    if (!current || current.thread !== "main") return null;
    return core.sessions().find((s) => s.id === current.session)?.status ?? null;
  };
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
        online={() => core.state() === "open" && core.listed()}
        onContinue={resume}
        onOlder={() => core.older(current)}
        more={() => !current.complete()}
      />
    );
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
        {flow()}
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
