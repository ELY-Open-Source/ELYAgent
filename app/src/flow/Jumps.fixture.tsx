import { host, mount, Storage, View } from "nsh";
import { Window } from "nsh/desktop";
import { Core, type Link } from "../net/core";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { Flow } from "./Flow";

/** A long thread behind the app's own Core client: a message every 20 events, 12 tool calls in a row after each; with `calls` one every 300, calls alone after it. */
const thread: ThreadEvent[] = [];
let calls = false;
let every = 20;
const grow = (to: number) => {
  for (let seq = thread.length + 1; seq <= to; seq++) {
    const i = (seq - 1) % every;
    const e = i === 0 ? { type: "user", text: `question ${(seq - 1) / every + 1}`, files: [], turn: (seq - 1) / every + 1 } : calls || i <= 12 ? { type: "tool", id: `t${seq}`, title: `Read ${seq}`, kind: "read", status: "completed" } : { type: "text", text: `line ${seq}\n\n` };
    thread.push({ seq, at: 0, ...e } as ThreadEvent);
  }
};
let session = { id: "s", dir: "/w", agent: "a", title: "t", status: "waiting", goal: false, created: 0, active: 0, rev: 1 } as Session;
let waits: (() => void)[] | null = null;
/** Reads let go before they came. */
let passes = 0;
const queue: string[] = [];
let wake: (() => void) | null = null;
const push = (frame: unknown) => {
  queue.push(JSON.stringify(frame));
  wake?.();
};
const link: Link = {
  async write(data: string) {
    const { id, method, params } = JSON.parse(data);
    const reply = (result: unknown) => push({ type: "reply", id, reply: { method, result } });
    if (method === "sessions.list") return reply({ sessions: [session], more: false });
    if (method === "thread.turns") return reply({ turns: thread.flatMap((e) => (e.type === "user" && e.seq > params.after ? [{ seq: e.seq, at: 0, text: e.text }] : [])), more: false });
    if (method !== "thread.read") return;
    const page = params.after != null ? thread.slice(params.after, params.after + 200) : thread.slice(0, params.before != null ? params.before - 1 : undefined).slice(-200);
    if (waits && params.after != null && (passes === 0 || !passes--)) await new Promise<void>((go) => waits!.push(go));
    reply(page);
  },
  async read() {
    while (!queue.length) await new Promise<void>((go) => (wake = go));
    return queue.shift()!;
  },
  close() {},
};
session = { ...session, ended: 6_000 } as Session;
void Storage.getItem("calls").then((v) => {
  if (v) [calls, every] = [true, 300];
  grow(6_000);
  push({ type: "hello", version: 4 });
});
const core = new Core(async () => link, async () => {});
core.run();
/** Holds back the reads after an event, `true`, or lets the `n` first of them go. */
host.on<boolean | number>("hold", (v) => {
  if (v === true) [waits, passes] = [[], 0];
  else if (v === false) [waits?.splice(0).forEach((go) => go()), (waits = null)];
  else {
    const now = waits?.splice(0, v) ?? [];
    passes += v - now.length;
    now.forEach((go) => go());
  }
});
host.on<number>("grow", (to) => {
  const from = thread.length;
  grow(to);
  for (const event of thread.slice(from)) push({ type: "event", session: "s", thread: "main", event });
});

const view = core.watch("s", "main");
function App() {
  const flow = () => {
    view.restarts();
    return (
      <Flow
        events={view.events}
        status={() => "waiting"}
        onOpen={() => {}}
        online={() => core.state() === "open"}
        onContinue={() => {}}
        onOlder={(ready) => core.older(view, ready)}
        more={() => !view.complete()}
        head={() => view.head}
        onTrim={(seq) => core.trim(view, seq)}
        readers={view.readers}
        readTurns={(after) => core.call("thread.turns", { session: "s", thread: "main", after })}
        onJump={(seq) => core.jump(view, seq)}
        behind={() => view.behind}
      />
    );
  };
  return (
    <View class="flex-1 bg-background">
      <View class="flex-1">{flow()}</View>
      <View testID={`restarts:${view.restarts()}`} style={{ width: 1, height: 1 }} />
      <View testID={`last:${view.last()}`} style={{ width: 1, height: 1 }} />
      <View testID={`held:${view.first()}-${view.last()}`} style={{ width: 1, height: 1 }} />
    </View>
  );
}

mount(() => (
  <Window id="main" title="Ely">
    <App />
  </Window>
));
