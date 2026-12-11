import { cleanup, mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Core, local, type ConnState } from "./net/core";
import { StatusDot } from "./ui/kit";
import { space } from "./ui/tokens";

const SIDEBAR = 280;
const WAITING = { connecting: "conn.connecting", reconnecting: "conn.reconnecting" } as const;

function App() {
  const core = new Core(local);
  core.run();
  cleanup(() => core.close());
  return (
    <View testID="main" class="flex-1 flex-row bg-background">
      <View testID="sidebar" style={{ width: SIDEBAR, padding: space(4), gap: space(2) }}>
        {core.state() === "open" ? null : <StatusDot testID="conn" label={t(WAITING[core.state() as Exclude<ConnState, "open">])} variant="busy" />}
      </View>
      <View testID="thread" class="flex-1" />
    </View>
  );
}

mount(() => (
  <Window id="main" title={t("app.name")}>
    <App />
  </Window>
));
