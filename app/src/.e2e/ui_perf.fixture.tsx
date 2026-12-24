import { host, mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Composer } from "../composer/Composer";
import { createComposerState } from "../composer/state";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import { SessionTree } from "../tree/SessionTree";

const START = Date.now();
const machine = { id: "local", name: "Workstation", online: true };
const session = (i: number): Session =>
  ({
    id: `s${i}`,
    dir: `/work/p${Math.floor(i / 20)}`,
    agent: "claude",
    title: `Fix the ${i % 7 ? "login" : "retry"} flow ${i}`,
    status: i % 50 === 3 ? "running" : "waiting",
    goal: false,
    created: START - i * 1000,
    active: START - i * 60_000,
    rev: 1,
    pinned: i % 40 === 0,
    ...(i % 25 === 1 ? { pr: { number: i, state: "open", url: "https://example.com" } } : {}),
    ...(i % 100 === 5 ? { permits: ["p"] } : {}),
  }) as Session;
const agent: AgentInfo = {
  decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
  builtin: true,
  found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
  enabled: { on: true, models: Array.from({ length: 30 }, (_, i) => `m${i}`), manual: [] },
  catalog: { models: Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` })), current: "m0", levels: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
};

const done = signal("");
const shown = signal(false);
const kind = signal("");
const list = signal<MachineSessions[]>([]);
const state = createComposerState();
const frame = () => new Promise<void>((next) => requestAnimationFrame(() => next()));
const at = (l: number[], q: number) => [...l].sort((a, b) => a - b)[Math.floor(l.length * q)]?.toFixed(2) ?? "-";
const both = (alone: number[], whole: number[]) => `${at(alone, 0.5)}/${at(alone, 0.95)} ms, frame ${at(whole, 0.5)}/${at(whole, 0.95)} ms`;

/** The middle and 95th percentile of `n` changes, alone and with the frame they show in. */
async function measure(n: number, change: (i: number) => void): Promise<string> {
  const [alone, whole]: number[][] = [[], []];
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    change(i);
    alone.push(performance.now() - t);
    await frame();
    whole.push(performance.now() - t);
  }
  return both(alone, whole);
}

/** What a search key takes, from the first read of the machines it causes. */
const keys = { on: false, alone: [] as number[], whole: [] as number[] };
let begun = 0;
const machines = () => {
  if (keys.on && !begun) {
    const t = (begun = performance.now());
    queueMicrotask(() => keys.alone.push(performance.now() - t));
    void frame().then(() => {
      keys.whole.push(performance.now() - t);
      begun = 0;
    });
  }
  return list();
};
host.on("keys", () => (keys.on = true));
host.on("report", () => done.set(`KEYS ${both(keys.alone, keys.whole)} (${keys.alone.length})`));

void Storage.getItem("perf").then(async (perf) => {
  const [what, count] = perf!.split(":");
  const n = Number(count);
  kind.set(what);
  if (what === "sidebar") list.set([{ machine, sessions: Array.from({ length: n }, (_, i) => session(i)) }]);
  else state.setDraft("m:s", "word and more ".repeat(n / 14));
  await frame();
  const t = performance.now();
  shown.set(true);
  const alone = performance.now() - t;
  await frame();
  await frame();
  const open = `open ${alone.toFixed(0)} ms, frame ${(performance.now() - t).toFixed(0)} ms`;
  await new Promise((next) => setTimeout(next, 500));
  const change =
    what === "sidebar"
      ? (i: number) => {
          const k = (i * 37) % n;
          list.set([{ machine, sessions: list()[0].sessions.map((s, j) => (j === k ? { ...s, rev: s.rev + 1, context: { used: i, size: 200_000 } } : s)) }]);
        }
      : (i: number) => state.setDraft("m:s", `${state.draft("m:s")}${i % 6 ? "x" : " "}`);
  await measure(10, change);
  const pushes = await measure(100, change);
  const moves =
    what === "sidebar"
      ? await measure(50, (i) => list.set([{ machine, sessions: list()[0].sessions.map((s, j) => (j === (i * 53) % n ? { ...s, rev: s.rev + 1, active: Date.now() } : s)) }]))
      : "-";
  done.set(`DONE ${perf}: ${open} | change ${pushes} | reorder ${moves}`);
});

mount(() => (
  <Window id="main" title="ui perf">
    <View class="flex-1 flex-row">
      <Text style={{ width: 200 }}>{done()}</Text>
      {shown() && kind() === "sidebar" ? (
        <View style={{ width: 280, padding: 8 }}>
          <SessionTree machines={machines} selected={() => ({ machine: "local", session: "s30", thread: "main" })} onSelect={() => {}} onNew={() => {}} onDelete={() => {}} onUpdate={async () => {}} />
        </View>
      ) : null}
      {shown() && kind() === "composer" ? (
        <View class="flex-1" style={{ justifyContent: "flex-end" }}>
          <Composer
            sessionKey={() => "m:s"}
            state={state}
            locked={() => true}
            status={() => "running"}
            goal={() => false}
            swarm={() => false}
            agent={() => "claude"}
            model={() => "m0"}
            workflow={() => null}
            agents={() => [agent]}
            workflows={() => []}
            online={() => true}
            onSend={() => Promise.resolve()}
            onStop={() => Promise.resolve()}
            onGoal={() => {}}
            files={() => Promise.resolve({ entries: [], truncated: false })}
          />
        </View>
      ) : null}
    </View>
  </Window>
));
