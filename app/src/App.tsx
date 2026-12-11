import { cleanup, effect, mount, Text, View } from "nsh";
import { Application, Tray, Window, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Core, local } from "./net/core";
import { trayIcon } from "./tray/icon";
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
  const state = () => core.state();
  return (
    <View testID="main" class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: SIDEBAR, padding: space(4), gap: space(2) }}>
        {state() === "unreachable" ? (
          <Text testID="conn" class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: space(5) }}>
            {t("conn.unreachable", { command: START })}
          </Text>
        ) : state() === "open" ? null : (
          <StatusDot testID="conn" label={t(WAITING[state() as keyof typeof WAITING])} variant="busy" />
        )}
      </View>
      <View testID="thread" class="flex-1" />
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
