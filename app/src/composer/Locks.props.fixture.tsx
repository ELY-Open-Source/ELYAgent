import { host, mount, signal, Text, View } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

const AGENT = { decl: { id: "a", name: "A" }, builtin: true, enabled: { on: true, models: ["m1", "m2"], manual: [] }, fit: "worker", checking: false, login: false } as unknown as AgentInfo;

/** The composer over two open sessions; each send and change waits for host `settle`, and `calls` lists them. */
function Fixture() {
  const session = signal("s");
  host.on<string>("session", (s) => session.set(s));
  const state = createComposerState();
  host.on<{ unit: string; count: number }>("text", ({ unit, count }) => state.setDraft(`m:${session()}`, unit.repeat(count)));
  const calls = signal<string[]>([]);
  const held: { done: () => void; fail: (e: Error) => void }[] = [];
  host.on<{ i: number; ok: boolean }>("settle", ({ i, ok }) => (ok ? held[i].done() : held[i].fail(new Error("refused"))));
  const ask = (what: string) => {
    calls.set([...calls(), `${what} ${session()}`]);
    return new Promise<void>((done, fail) => held.push({ done, fail }));
  };
  return (
    <View style={{ flex: 1, justifyContent: "flex-end" }}>
      <Text testID="calls" accessibilityLabel={calls().join(",")}>calls</Text>
      <Composer
        sessionKey={() => `m:${session()}`}
        height={() => 640}
        state={state}
        locked={() => true}
        status={() => "waiting"}
        goal={() => false}
        swarm={() => false}
        agent={() => "a"}
        model={() => "m1"}
        workflow={() => null}
        agents={() => [AGENT]}
        workflows={() => [{ name: "w", roles: [], prompt: "", default: true, builtin: true }]}
        online={() => true}
        onSend={() => ask("send")}
        onGoal={() => ask("goal")}
        onConfig={() => ask("config")}
        permission={() => "auto"}
        onPermission={() => ask("config")}
        onSessionSwarm={() => ask("swarm")}
      />
    </View>
  );
}

mount(() => <Fixture />);
