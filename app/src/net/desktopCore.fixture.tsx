import { host, mount, signal, Text } from "nsh";
import type { Core } from "./core";
import { useDesktopCoreLauncher } from "./desktopCore";

function Fixture() {
  const state = signal("open");
  const outdated = signal(false);
  const running = signal(false);
  const listed = signal(false);
  const reconnects = signal(0);
  const core = {
    state,
    outdated,
    listed,
    sessions: () => (running() ? [{ status: "running" }] : []),
    reconnect: () => reconnects.set(reconnects() + 1),
  } as unknown as Core;
  host.on<boolean>("running", (on) => running.set(Boolean(on)));
  host.on<boolean>("listed", (on) => listed.set(Boolean(on)));
  host.on<boolean>("older", (on) => {
    outdated.set(Boolean(on));
    state.set(on ? "reconnecting" : "open");
  });
  useDesktopCoreLauncher(core);
  return <Text testID="probe">{`reconnects:${reconnects()}`}</Text>;
}

mount(() => <Fixture />);
