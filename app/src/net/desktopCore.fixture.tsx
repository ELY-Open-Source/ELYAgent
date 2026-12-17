import { host, mount, signal, Text } from "nsh";
import type { Core } from "./core";
import { useDesktopCoreLauncher } from "./desktopCore";

function Fixture() {
  const state = signal("open");
  const running = signal(false);
  const reconnects = signal(0);
  const core = {
    state,
    listed: () => true,
    sessions: () => (running() ? [{ status: "running" }] : []),
    reconnect: () => reconnects.set(reconnects() + 1),
  } as unknown as Core;
  host.on<boolean>("running", (on) => running.set(Boolean(on)));
  useDesktopCoreLauncher(core);
  return <Text testID="probe">{`reconnects:${reconnects()}`}</Text>;
}

mount(() => <Fixture />);
