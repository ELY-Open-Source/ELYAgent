import { computed, effect, host, mount, signal, Storage, Text, View } from "nsh";
import type { SendKey } from "../commands/shortcuts";
import { Failed } from "../net/core";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Permission } from "../protocol/Permission";
import type { Status } from "../protocol/Status";
import { escapeLayer } from "../ui/escape";
import { space } from "../ui/tokens";
import { answers as answerLog, Approval, type Ask } from "./Approval";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

const CAPS = { resume: false, fork: false, image: false, resource: false, modes: [{ id: "default", name: "Default" }], auth: [] };
const AGENTS: AgentInfo[] = [
  {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false,
    login: false,
  },
];

const ASKS: Ask[] = [
  {
    id: "a1",
    request: {
      tool: { id: "t1", title: "touch notes.txt", kind: "execute" },
      options: [
        { id: "yes", name: "Allow", kind: "allow_once" },
        { id: "always", name: "Always allow", kind: "allow_always" },
        { id: "no", name: "Reject", kind: "reject_once" },
      ],
    },
  },
  { id: "a2", request: { tool: null, options: [{ id: "blue", name: "Blue", kind: "allow_once" }] } },
  {
    id: "a4",
    request: {
      tool: { id: "t4", title: "Run a build", kind: "execute", input: { command: "rm -rf build && cargo build --release --target x86_64-pc-windows-msvc", cwd: "/repo/app" } },
      options: [
        { id: "l1", name: "Yes, and don't ask again for rm -rf build in this folder for the rest of this session", kind: "allow_always" },
        { id: "l2", name: "Yes, and don't ask again for rm -rf build in this folder for the rest of this conversation", kind: "allow_always" },
      ],
    },
  },
  { id: "a3", request: null },
];

/** A dialog over the app as the delete dialog opens one: Escape closes it. */
function Modal(props: { onClose: () => void }) {
  escapeLayer({ close: props.onClose, text: true, modal: true });
  return <Text testID="modal-open">modal</Text>;
}

function App() {
  const scenario = signal("");
  const permission = signal<Permission>("auto");
  const asks = signal<Ask[]>([]);
  const status = signal<Status | null>("running");
  const did = signal("");
  const modal = signal(false);
  const agents = signal(AGENTS);
  const key = signal("m:s");
  const state = createComposerState();
  const covered = signal(false);
  host.on<boolean>("cover", (on) => covered.set(on));
  const room = signal(640);
  host.on<number>("room", (h) => room.set(h));
  const queue = signal<{ id: string; text: string; at: number }[]>([]);
  host.on("queue", () => queue.set([{ id: "q1", text: "run it", at: 1 }]));
  Storage.getItem("scenario").then((v) => {
    scenario.set(v ?? "");
    if (v === "asks" || v === "refuse" || v === "refuse-tight") asks.set(ASKS);
    if (v === "planless") agents.set(AGENTS.map((a) => ({ ...a, caps: CAPS })));
  });
  const sendKey = signal<SendKey | null>(null);
  Storage.getItem("sendKey").then((v) => sendKey.set(v as SendKey | null));
  host.on("ask", () => asks.set(ASKS));
  host.on<Ask[]>("asks", (list) => asks.set(list));
  const locked = () => scenario() !== "draft";
  const answers = answerLog();
  /** How long the request answered last had stood first, in milliseconds. */
  const took = signal(-1);
  let since = 0;
  const first = computed(() => asks()[0]?.id);
  effect(() => {
    if (first() !== undefined) since = Date.now();
  });
  const choose = (id: string, option: string, given?: unknown) => {
    took.set(Date.now() - since);
    if (given) return (did.set(`gave:${id}:${option}:${JSON.stringify(given)}`), asks.set(asks().filter((a) => a.id !== id)), Promise.resolve());
    if ((scenario() === "refuse" || scenario() === "refuse-tight") && id === "a1") did.set(`tried:${id}:${option}`);
    if ((scenario() === "refuse" || scenario() === "refuse-tight") && id === "a1") return new Promise((_, fail) => setTimeout(() => fail(new Failed({ kind: "agent", message: "no pending permission request" })), 1500));
    did.set(`chose:${id}:${option}`);
    asks.set(asks().filter((a) => a.id !== id));
    return Promise.resolve();
  };
  return (
    <View style={{ flex: 1, justifyContent: "flex-end", gap: space(2), paddingBottom: scenario() === "refuse-tight" ? 220 : 0 }}>
      <Text testID="did">{did() || "-"}</Text>
      <Text testID="took">{`took:${took()}`}</Text>
      {scenario() === "bare" ? null : (
        <>
          <View testID="modal" role="button" onPress={() => modal.set(true)} style={{ height: space(6) }} />
          {modal() ? <Modal onClose={() => modal.set(false)} /> : null}
          <View testID="other-session" role="button" onPress={() => key.set("m:t")} style={{ height: space(6) }} />
          <View testID="first-session" role="button" onPress={() => key.set("m:s")} style={{ height: space(6) }} />
          <View testID="give-caps" role="button" onPress={() => agents.set(AGENTS.map((a) => ({ ...a, caps: CAPS })))} style={{ height: space(6) }} />
          <View testID="no-agents" role="button" onPress={() => agents.set([])} style={{ height: space(6) }} />
        </>
      )}
      <Composer
        sessionKey={key}
        state={state}
        compact={() => scenario() === "refuse-tight"}
        height={() => (scenario() === "refuse-tight" ? 110 : room())}
        queue={queue}
        onQueue={() => Promise.resolve()}
        locked={locked}
        status={() => (locked() ? status() : null)}
        goal={() => false}
        swarm={() => false}
        agent={() => "claude"}
        model={() => "opus"}
        workflow={() => null}
        agents={agents}
        workflows={() => []}
        online={() => true}
        onSend={(text) => Promise.resolve(did.set(`sent:${text}`))}
        sendKey={sendKey}
        onStop={() => {
          did.set("stopped");
          status.set("waiting");
          asks.set([]);
          return Promise.resolve();
        }}
        onGoal={() => {}}
        onConfig={() => Promise.resolve()}
        permission={permission}
        onPermission={(p) => {
          if (scenario() === "refuse") return Promise.reject(new Error("refused"));
          did.set(`permission:${p}`);
          permission.set(p);
          return Promise.resolve();
        }}
        asking={() => asks().length > 0}
        approval={(room, compact, badges, stop, beside) => (
          <Approval
            asks={asks}
            room={room}
            compact={compact}
            badges={badges}
            alone={beside.alone}
            writing={beside.writing}
            covered={covered}
            online={() => true}
            running={() => status() === "running"}
            answered={(id) => answers.of(`${key()}\n${id}`)}
            form={(id) => answers.form(`${key()}\n${id}`)}
            onForm={(id, form) => answers.fill(`${key()}\n${id}`, form)}
            onChoose={(id, option, given) => answers.track(`${key()}\n${id}`, () => choose(id, option, given))}
            onStop={stop.halt}
          />
        )}
      />
    </View>
  );
}

mount(() => <App />);
