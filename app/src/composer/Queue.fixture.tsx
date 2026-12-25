import { host, mount, signal, Storage, Text, View } from "nsh";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { QueueAction } from "../protocol/QueueAction";
import type { Queued } from "../protocol/Queued";
import type { Status } from "../protocol/Status";
import { space } from "../ui/tokens";
import { Approval } from "./Approval";
import type { SendKey } from "../commands/shortcuts";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

const QUEUE: Queued[] = [
  { id: "q1", text: "Also update the README" },
  { id: "q2", text: "Then run the tests", files: [{ kind: "image", name: "shot.png", mime: "image/png" } as never, { kind: "file", name: "a.rs" } as never] },
  { id: "q3", text: "And open a PR" },
];

/** The session's agent, one that takes a message into its running turn. */
const STEERING: AgentInfo = { decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] }, builtin: true, found: null, enabled: { on: true, models: [], manual: [] }, checks: null, fit: "worker", checking: false, login: false, caps: { resume: true, fork: true, image: false, resource: false, steer: true, modes: [], auth: [] } };

function App() {
  const scenario = signal("");
  const queue = signal<Queued[]>([]);
  const status = signal<Status>("running");
  const did = signal("");
  const key = signal("m:s");
  const sendKey = signal<SendKey | null>(null);
  Storage.getItem("sendKey").then((v) => sendKey.set(v as SendKey | null));
  host.on("drop", () => queue.set(queue().slice(1)));
  host.on("close", () => state.setQueueEditing(key(), null));
  host.on("idle", () => status.set("waiting"));
  const active = signal(1);
  host.on("next", () => active.set(active() + 1));
  const tight = signal(false);
  host.on("tight", () => tight.set(true));
  host.on<string>("gone", (id) => queue.set(queue().filter((q) => q.id !== id)));
  const refuse = () => Promise.reject(new Failed({ kind: "bad_request", message: "the turn already ended" }));
  const stop = () =>
    scenario() === "stopfail-slow" ? new Promise((done) => setTimeout(done, 300)).then(refuse) : scenario().startsWith("stopfail") ? refuse() : Promise.resolve();
  const state = createComposerState();
  Storage.getItem("scenario").then((v) => {
    scenario.set(v ?? "");
    const more = (n: number) => Array.from({ length: n }, (_, i) => QUEUE.map((q) => ({ ...q, id: `${q.id}${"b".repeat(i + 1)}` }))).flat();
    queue.set(v === "both" || v === "stopfail-ask" ? [...QUEUE, ...more(1)] : v === "keyboard" ? [...QUEUE, ...more(4)] : QUEUE);
    if (v === "idle") status.set("waiting");
  });
  const onQueue = (id: string, action: QueueAction): Promise<{ queue?: Queued[] } | void> => {
    if (action.kind === "steer") {
      did.set(`steer:${id}`);
      if (scenario() === "steer-refused") return Promise.reject(new Failed({ kind: "invalid", message: "no running turn that takes a message" }));
      // Core tells of a message the agent did not take only by the queue it answers with.
      if (scenario() !== "steer-kept") queue.set(queue().filter((q) => q.id !== id));
      return Promise.resolve({ queue: queue() });
    }
    if (scenario() === "vanish") {
      queue.set([]);
      return Promise.reject(new Failed({ kind: "bad_request", message: `no queued message ${id}` }));
    }
    if (scenario() === "sent" && action.kind === "edit") {
      setTimeout(() => queue.set(queue().slice(1)), 50);
      return new Promise((done) => setTimeout(() => done(did.set(`${action.kind}:${id}`)), 300));
    }
    if (scenario() === "slow") return new Promise((done) => setTimeout(() => done(did.set(`${action.kind}:${id}`)), 500));
    if (scenario() === "refuse") return new Promise((_, fail) => setTimeout(() => fail(new Failed({ kind: "bad_request", message: `message ${id} is being sent` })), 200));
    const list = [...queue()];
    const at = list.findIndex((q) => q.id === id);
    const [item] = list.splice(at, 1);
    if (action.kind === "edit") list.splice(at, 0, { ...item, text: action.text });
    if (action.kind === "move") list.splice(action.to, 0, item);
    if (action.kind === "send" && status() === "running") status.set("waiting");
    did.set(`${action.kind}:${id}`);
    queue.set(list);
    return Promise.resolve();
  };
  return (
    <View style={{ flex: 1, justifyContent: "flex-end", gap: space(2), paddingBottom: scenario() === "keyboard" ? 444 : 0 }}>
      <View testID="other-session" role="button" onPress={() => key.set(key() === "m:s" ? "m:t" : "m:s")} style={{ height: space(6) }} />
      <View testID="elsewhere" role="button" onPress={() => queue.set(queue().slice(1))} style={{ height: space(6) }} />
      <Text testID="did">{did() || "-"}</Text>
      <Text testID="order">{queue().map((q) => q.id).join(",") || "empty"}</Text>
      <Composer
        sessionKey={key}
        height={() => (scenario() === "keyboard" ? 400 : scenario() === "stopfail-short" ? 330 : 640)}
        state={state}
        locked={() => true}
        status={status}
        goal={() => false}
        swarm={() => false}
        agent={() => "claude"}
        model={() => null}
        workflow={() => null}
        agents={() => (scenario().startsWith("steer") ? [STEERING] : [])}
        workflows={() => []}
        online={() => true}
        onSend={(text) => Promise.resolve(did.set(`sent:${text}`))}
        sendKey={sendKey}
        onStop={stop}
        turnAt={active}
        compact={tight}
        onGoal={() => {}}
        queue={queue}
        onQueue={onQueue}
        asking={() => scenario() === "both" || scenario() === "stopfail-ask"}
        approval={(room, compact, badges, halt, beside) => (
          <Approval
            asks={() => [{ id: "a", request: { tool: { id: "t", title: "Run a build", kind: "execute", input: { command: Array.from({ length: 30 }, (_, i) => `step ${i}`).join("\n") } }, options: [{ id: "y", name: "Allow", kind: "allow_once" }] } }]}
            room={room}
            compact={compact}
            badges={badges}
            alone={beside.alone}
            writing={beside.writing}
            online={() => true}
            running={() => true}
            answered={() => ({ pending: false, failure: null })}
            onChoose={() => Promise.resolve()}
            onStop={halt.halt}
            stopError={halt.error}
          />
        )}
      />
    </View>
  );
}

mount(() => <App />);
