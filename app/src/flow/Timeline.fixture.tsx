import { host, mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import type { Asked } from "../protocol/Asked";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Turns } from "../protocol/Turns";
import { createTurns, Timeline } from "./Timeline";

/** A thread the test grows, and a Core that lists its user messages three at a time. */
let thread: ThreadEvent[] = [];
const events = signal<readonly ThreadEvent[]>([]);
const online = signal(true);
const at = signal(0);
const reads = signal(0);
const jumps = signal<readonly number[]>([]);
let refuse = false;
/** Reads wait while the connection is up, and fail as it is lost. */
let cut: (() => void)[] | null = null;

const read = async (after: number): Promise<Turns> => {
  reads.set(reads() + 1);
  if (cut) await new Promise<void>((_, fail) => cut!.push(() => fail(new Error("connection closed"))));
  if (refuse) throw new Error("unknown method");
  const all = thread.flatMap((e): Asked[] => (e.type === "user" && e.seq > after ? [{ seq: e.seq, at: e.at, text: e.text.trim().split("\n")[0].trim() }] : []));
  return { turns: all.slice(0, 3), more: all.length > 3 };
};

/** `held` is the seq the view's events begin at. */
host.on<{ thread: ThreadEvent[]; held: number }>("thread", (m) => {
  thread = m.thread;
  events.set(thread.filter((e) => e.seq >= m.held));
});
host.on<boolean>("online", (v) => online.set(v));
host.on<boolean>("refuse", (v) => void (refuse = v));
host.on<boolean>("hold", (v) => {
  cut?.forEach((fail) => fail());
  cut = v ? [] : null;
});
host.on<number>("at", (v) => at.set(v));

function App() {
  const turns = createTurns({ events, online, read });
  return (
    <View testID="area" class="flex-1 bg-background">
      <Timeline turns={turns} at={at} onJump={(seq) => jumps.set([...jumps(), seq])} />
      <View testID={`reads:${reads()}`} style={{ width: 1, height: 1 }} />
      <View testID={`jumps:${jumps().join(",")}`} style={{ width: 1, height: 1 }} />
      <View testID={`turns:${turns().map((a) => a.seq).join(",")}`} style={{ width: 1, height: 1 }} />
    </View>
  );
}

mount(() => (
  <Window id="main" title="Ely">
    <App />
  </Window>
));
