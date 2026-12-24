import { host, mount, signal, Text, View } from "nsh";
import { Failed } from "../net/core";
import { answers as answerLog, Approval } from "./Approval";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

/** Two sessions whose requests an approval card shows one at a time; every answer and stop waits for host `settle`, and `calls` lists them. */
function Fixture() {
  const state = createComposerState();
  const answers = answerLog();
  const session = signal("s");
  const online = signal(true);
  const asks = signal<Record<string, string[]>>({ s: ["s1", "s2", "s3"], t: ["t1", "t2"] });
  const calls = signal<string[]>([]);
  const held: { done: () => void; fail: (e: unknown) => void }[] = [];
  const ask = (what: string) =>
    new Promise<void>((done, fail) => {
      held.push({ done, fail });
      calls.set([...calls(), what]);
    });
  host.on<string>("session", (s) => session.set(s));
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on<string>("ask", (id) => asks.set({ ...asks(), [id[0]]: [...asks()[id[0]], id] }));
  host.on<{ i: number; why: string }>("settle", ({ i, why }) => {
    if (why) return held[i].fail(new Failed({ kind: "agent", message: why }));
    asks.set(Object.fromEntries(Object.entries(asks()).map(([s, ids]) => [s, ids.filter((id) => id !== calls()[i])])));
    held[i].done();
  });
  const key = (id: string) => `m:${session()}\n${id}`;
  return (
    <View class="flex-1 bg-background" style={{ justifyContent: "flex-end" }}>
      <Text testID="calls" accessibilityLabel={calls().join(",")}>calls</Text>
      <Composer
        sessionKey={() => `m:${session()}`}
        state={state}
        locked={() => true}
        status={() => "running"}
        goal={() => false}
        swarm={() => false}
        agent={() => "a"}
        model={() => null}
        workflow={() => null}
        agents={() => []}
        workflows={() => []}
        online={online}
        onSend={() => Promise.resolve()}
        onStop={() => ask(`stop ${session()}`)}
        onGoal={() => {}}
        asking={() => asks()[session()].length > 0}
        approval={(room, compact, badges, stop) => (
          <Approval
            asks={() => asks()[session()].map((id) => ({ id, request: { tool: null, options: [{ id: `${id}-yes`, name: "Allow", kind: "allow_once" }] } }))}
            room={room}
            compact={compact}
            badges={badges}
            online={online}
            running={() => true}
            answered={(id) => answers.of(key(id))}
            onChoose={(id) => answers.track(key(id), () => ask(id))}
            onStop={stop.halt}
            stopError={stop.error}
          />
        )}
      />
    </View>
  );
}

mount(() => <Fixture />);
