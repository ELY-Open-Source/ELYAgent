import { host, mount, signal, Text, View } from "nsh";
import type { Core } from "./core";
import { useDesktopCoreLauncher } from "./desktopCore";

function Fixture() {
  const state = signal("open");
  const foreign = signal(false);
  const running = signal(false);
  const listed = signal(false);
  const reconnects = signal(0);
  let reads = 0;
  const shownReads = signal(0);
  host.on("reads", () => shownReads.set(reads));
  const core = {
    state,
    foreign,
    listed,
    sessions: () => (reads++, running() ? [{ status: "running" }] : []),
    reconnect: () => reconnects.set(reconnects() + 1),
  } as unknown as Core;
  host.on<boolean>("running", (on) => running.set(Boolean(on)));
  host.on<boolean>("listed", (on) => listed.set(Boolean(on)));
  host.on<boolean>("older", (on) => {
    foreign.set(Boolean(on));
    state.set(on ? "reconnecting" : "open");
  });
  host.on<string>("state", (s) => state.set(s));
  const launcher = useDesktopCoreLauncher(core);
  host.on("retry", () => launcher.retry());
  return (
    <View>
      <Text testID="probe">{`reconnects:${reconnects()}`}</Text>
      <Text>{`reads:${shownReads()}`}</Text>
      <Text>{`stuck:${launcher.stuck()}`}</Text>
    </View>
  );
}

mount(() => <Fixture />);
