import { host, mount, signal, View } from "nsh";
import { Window } from "nsh/desktop";
import { Core, type Link } from "../net/core";
import type { Session } from "../protocol/Session";
import { ExportFile } from "ely/app";
import { createExport } from "./export";

/** Two machines' Cores, each with one thread of 450 events that, once `growing`, gets another with every read; `held` reads wait. */
let growing = false;
let held: (() => void)[] | null = null;
const thread = Array.from({ length: 450 }, (_, i) => ({ seq: i + 1, at: 0, type: i % 2 ? "text" : "user", text: `line ${i + 1}.`, ...(i % 2 ? {} : { turn: i / 2 + 1 }) }));
const closed = signal(0);

const dials = signal(0);
const dial = async (): Promise<Link> => {
  dials.set(dials() + 1);
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  return {
    write: async (data) => {
      const { id, method, params } = JSON.parse(data);
      if (held) await new Promise<void>((go) => held!.push(go));
      if (growing) thread.push({ seq: thread.length + 1, at: 0, type: "text", text: `line ${thread.length + 1}.` });
      queue.push(JSON.stringify({ type: "reply", id, reply: { method, result: params.after == null ? thread.slice(-200) : thread.slice(params.after, params.after + 200) } }));
      wake?.();
    },
    // A close that ends no read, as NSH's may not.
    read: async () => {
      while (!queue.length) await new Promise<void>((go) => (wake = go));
      return queue.shift()!;
    },
    close: () => closed.set(closed() + 1),
  };
};
const cores = new Map([["a", new Core(dial)], ["b", new Core(dial)]]);
const exporter = createExport({ coreFor: (m) => cores.get(m) ?? null, names: () => ({ agent: "Agent", model: null }), onFailed: () => {} })!;

/** Asks for an export of each machine's session at once; `then` happens under the save dialog or while the head is written: the first machine becomes another's, or the app quits. */
host.on<{ of: string[]; then?: "swap" | "stop"; at?: "dialog" | "head" }>("export", ({ of, then, at }) => {
  for (const machine of of) exporter.run({ machine, session: { id: "s", title: machine, dir: "/w", created: 0 } as Session });
  if (!then) return;
  const act = () => {
    if (then === "stop") return void exporter.stop();
    cores.get(of[0])!.close();
    cores.set(of[0], new Core(dial));
  };
  if (at === "dialog") return act();
  const wait = () => (exporter.state()?.at === "busy" ? setTimeout(act, 20) : setTimeout(wait, 5));
  wait();
});
/** Every line leaves a fence open, so each is looked into. */
host.on("fences", () => {
  thread.forEach((e) => void (e.text += "\n~~~"));
  // Stood in for here, as a test waits for a call that its own stand-in leaves without an answer.
  ExportFile.closed = () => new Promise((go, fail) => looks.set([...looks(), (how) => (how === "answered" ? go("late") : fail(new Error("no end found")))]));
});
const looks = signal<((how: "answered" | "failed") => void)[]>([]);
host.on<"answered" | "failed">("look", (how) => looks().at(-1)!(how));
host.on<boolean>("grow", (v) => void (growing = v));
host.on<boolean>("hold", (v) => {
  held?.forEach((go) => go());
  held = v ? [] : null;
});
host.on<string>("close", (m) => cores.get(m)!.close());
const stopped = signal(false);
host.on("stop", () => void exporter.stop().then(() => stopped.set(true)));

mount(() => {
  const state = () => {
    const s = exporter.state();
    return s === null ? "none" : s.at === "failed" ? `failed: ${s.reason}` : s.at;
  };
  const row = (id: () => string) => <View testID={id()} style={{ width: 1, height: 1 }} />;
  return (
    <Window id="main" title="Ely">
      {row(() => state())}
      {row(() => (exporter.busy() ? "taken" : "free"))}
      {row(() => `closed:${closed()}`)}
      {row(() => `dials:${dials()}`)}
      {row(() => `looks:${looks().length}`)}
      {stopped() ? row(() => "stopped") : null}
    </Window>
  );
});
