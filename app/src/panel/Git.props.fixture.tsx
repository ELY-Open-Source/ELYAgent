import { host, mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { ErrorKind } from "../protocol/ErrorKind";
import type { GitState } from "../protocol/GitState";
import { ChangesPanel } from "./ChangesPanel";
import { GitBar } from "./GitBar";

type Settle = { i: number; state?: GitState; fail?: { kind: ErrorKind; message: string } };

/** The changes tab with its git area; every call waits for host `settle`, and `calls` lists them in order. */
function Fixture() {
  const calls = signal<string[]>([]);
  const held: { done: (v: never) => void; fail: (e: unknown) => void }[] = [];
  const ask = <T,>(kind: string) =>
    new Promise<T>((done, fail) => {
      held.push({ done, fail });
      calls.set([...calls(), kind]);
    });
  const online = signal(true);
  const running = signal(false);
  const turn = signal(1);
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on<boolean>("running", (on) => running.set(Boolean(on)));
  host.on("turn", () => turn.set(turn() + 1));
  host.on<Settle>("settle", ({ i, state, fail }) => (fail ? held[i].fail(new Failed(fail)) : held[i].done((state ?? { text: "" }) as never)));
  const target = () => ({ machine: "m", session: "s" });
  return (
    <View class="flex-1 bg-background">
      <Text testID="calls" accessibilityLabel={calls().join(",")}>calls</Text>
      <Text testID="given" accessibilityLabel={`${online() ? "online" : "offline"} ${running() ? "running" : "idle"}`}>given</Text>
      <ChangesPanel
        target={target}
        turn={turn}
        running={running}
        online={online}
        onDiff={() => ask("diff")}
        more={() => false}
        onOlder={() => {}}
      />
      <GitBar target={target} online={online} running={running} stamp={() => String(turn())} title={() => "Title"} onGit={(_, action) => ask(action.kind)} />
    </View>
  );
}

mount(() => <Fixture />);
