import { createAnimatedValue, host, mount, Scroll, signal, Storage, Text, View, type InputRef, type JSX } from "nsh";
import { Window } from "nsh/desktop";
import { AutomationsPage } from "../automations/AutomationsPage";
import { fileChip } from "../composer/Attachments";
import { Composer } from "../composer/Composer";
import { createComposerState } from "../composer/state";
import { Flow } from "../flow/Flow";
import { ThreadView } from "../net/core";
import { ChangesPanel } from "../panel/ChangesPanel";
import { FilesPanel } from "../panel/FilesPanel";
import { FollowupStore } from "../panel/followup";
import { FollowupPanel } from "../panel/FollowupPanel";
import { WorkersPanel } from "../panel/WorkersPanel";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { AgentModelsDrawer } from "../settings/AgentModelsDrawer";
import { McpPage } from "../settings/McpPage";
import { SkillsPage } from "../settings/SkillsPage";
import { WorkflowsPage } from "../settings/WorkflowsPage";
import type { MachineSessions } from "../tree/model";
import { SessionTree } from "../tree/SessionTree";

/** What a scenario mounts and the changes timed on it, each with how often it runs. */
type Scene = { view: () => JSX.Element; ready?: () => Promise<unknown>; changes?: Record<string, (i: number) => void>; settle?: string[] };

const START = Date.now();
const range = <T,>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const agent = (models: number): AgentInfo => ({
  decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
  builtin: true,
  found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
  enabled: { on: true, models: range(models, (i) => `m${i}`), manual: [] },
  catalog: { models: range(models, (i) => ({ id: `m${i}`, name: `Model ${i}` })), current: "m0", levels: [] },
  checks: null, fit: "worker", checking: false, login: false,
});
const session = (i: number): Session =>
  ({ id: `s${i}`, dir: `/work/p${Math.floor(i / 10)}`, agent: "claude", title: `Fix the login flow ${i}`, status: "waiting", goal: false, created: START - i * 1000, active: START - i * 60_000, rev: 1 }) as Session;
const words = (n: number) => "word and more ".repeat(Math.ceil(n / 14)).slice(0, n);
const TARGET = { machine: "m", session: "s" };
const never = () => new Promise<never>(() => {});

function composer(kind: string, n: number): Scene {
  const state = createComposerState(kind === "stored" ? { store: Storage, machine: () => "m" } : undefined);
  const queue = kind === "queue" ? range(n, (i) => ({ id: `q${i}`, text: `Then look at file ${i}` })) : [];
  let input: InputRef | undefined;
  const files = kind === "attach" ? range(n, (i) => `src/dir/file${i}.ts`) : [];
  const size = kind === "queue" || kind === "attach" ? 1000 : n;
  if (files.length) state.setChips("m:s", files.map(fileChip));
  state.setDraft("m:s", `${kind === "slash" ? "/" : ""}${files.map((f) => `@${f} `).join("")}${words(size)}${kind === "at" ? " @s" : ""}`);
  const type = (i: number) => state.setDraft("m:s", `${state.draft("m:s")}${i % 6 || kind === "at" ? "x" : " "}`);
  const move = (i: number) => input?.setSelection(size - (i % 50));
  return {
    view: () => (
      <View class="flex-1" style={{ justifyContent: "flex-end" }}>
        <Composer
          sessionKey={() => "m:s"} state={state} locked={() => true} status={() => "running"} goal={() => false} swarm={() => false}
          agent={() => "claude"} model={() => "m0"} workflow={() => null} agents={() => [agent(30)]} workflows={() => []} online={() => true}
          onSend={() => Promise.resolve()} onStop={() => Promise.resolve()} onGoal={() => {}} queue={() => queue} onQueue={never}
          commands={() => range(60, (i) => ({ name: `word${i}`, description: "d" }))}
          skills={{ source: () => "m", list: async () => range(200, (i) => ({ name: `word skill ${i}`, path: `/s/${i}`, folder: null, description: "d", enabled: true })) }}
          files={async () => ({ entries: range(50, (i) => ({ path: `src/sx${i}.ts`, dir: false, changed: false })), truncated: false })}
          inputRef={(r) => (input = r)}
        />
      </View>
    ),
    changes: { key: type, ...(kind === "text" ? { caret: move } : {}) },
    settle: kind === "stored" ? ["key"] : [],
  };
}

function files(kind: string, n: number): Scene {
  const tree = async (_: unknown, folder: string | null) => {
    if (folder !== null) return range(kind === "deep" ? n : 100, (i) => ({ path: `${folder}/file${i}.ts`, dir: false, changed: false }));
    return range(kind === "deep" ? 60 : n, (i) => ({ path: i < 60 ? `dir${String(i).padStart(2, "0")}` : `file${i}.ts`, dir: i < 60, changed: i % 97 === 61 }));
  };
  return { view: () => <FilesPanel target={() => TARGET} online={() => true} onTree={tree} onRead={async () => ({ text: "line of text\n".repeat(n) }) as never} onDiff={async () => diff(20, 50) as never} /> };
}

const diff = (count: number, lines: number) => ({
  text: range(count, (f) => `diff --git a/src/f${f}.ts b/src/f${f}.ts\n--- a/src/f${f}.ts\n+++ b/src/f${f}.ts\n@@ -1,${lines} +1,${lines} @@\n${range(lines, (i) => `${i % 3 ? " " : i % 2 ? "+" : "-"}const value${i} = compute(${i});`).join("\n")}\n`).join(""),
});
function changes(kind: string, n: number): Scene {
  const running = signal(true);
  const text = kind === "files" ? diff(n, 40) : diff(1, n);
  return {
    view: () => <ChangesPanel target={() => TARGET} turn={() => 1} running={running} online={() => true} onDiff={async () => ({ ...text }) as never} more={() => false} onOlder={() => {}} />,
    changes: { reread: () => running.set(!running()) },
  };
}
/** The changes card at a turn's end, whose files are plain views. */
function card(n: number): Scene {
  const view = new ThreadView("s", "main");
  view.page([{ seq: 1, at: 0, type: "user", text: "go", turn: 1 }, { seq: 2, at: 1, type: "tool", id: "t", title: "Edit", kind: "edit", status: "completed" }, { seq: 3, at: 2, type: "status", status: "waiting" }] as ThreadEvent[]);
  return { view: () => flow(view, () => "waiting", async () => diff(n, 40).text) };
}

const flow = (view: ThreadView, status: () => Session["status"], turnDiff?: () => Promise<string>) => (
  <Flow events={view.events} status={status} onOpen={() => {}} online={() => true} onContinue={() => {}} onOlder={async (ready) => ready()} more={() => !view.complete()} head={() => view.head} onTrim={(seq) => view.trim(seq)} turnDiff={turnDiff} />
);
const MD: Record<string, (n: number) => string> = {
  prose: (n) => "A sentence of **plain** words that says `something` useful to read.\n\n".repeat(n / 68),
  code: (n) => `Here is the file:\n\n\`\`\`ts\n${"const value = compute(input, 42);\n".repeat(n / 34)}`,
  table: (n) => `| Name | Value | Note |\n| --- | --- | --- |\n${"| alpha | 12345 | some note |\n".repeat(n / 30)}`,
  list: (n) => "- an item of the list with `code` in it\n".repeat(n / 40),
};
function answer(kind: string, n: number): Scene {
  const view = new ThreadView("s", "main");
  view.page([{ seq: 1, at: 0, type: "user", text: "go", turn: 1 }, { seq: 2, at: 1, type: "text", text: MD[kind](n) }] as ThreadEvent[]);
  let seq = 2;
  return { view: () => flow(view, () => "running"), changes: { chunk: () => void view.push({ seq: ++seq, at: seq, type: "text", text: kind === "table" ? "| b | 2 | c |\n" : kind === "list" ? "- one\n" : "more words " } as ThreadEvent) } };
}
function tool(kind: string, n: number): Scene {
  const view = new ThreadView("s", "main");
  const out = "a line of build output that is of an ordinary length\n".repeat(n / 53);
  const call = { type: "tool", id: "t", title: "npm test", kind: "execute", status: "in_progress" };
  view.page([{ seq: 1, at: 0, type: "user", text: "go", turn: 1 }, { seq: 2, at: 1, ...call, input: { command: "npm test" }, ...(kind === "output" ? { output: out } : { terminal: out }) }] as unknown as ThreadEvent[]);
  let seq = 2;
  return { view: () => flow(view, () => "running"), changes: { chunk: () => void view.push({ seq: ++seq, at: seq, ...call, terminal: "another line\n" } as unknown as ThreadEvent) } };
}

const scroll = (child: () => JSX.Element) => <Scroll testID="page" class="flex-1" style={{ minHeight: 0 }}>{child()}</Scroll>;
function models(n: number): Scene {
  const info = signal(agent(n));
  const open = createAnimatedValue(1);
  return {
    view: () => scroll(() => <AgentModelsDrawer id="claude" info={info} catalog={() => info().catalog ?? undefined} isExpanded={() => true} drawerOpacity={open} loadingCatalog={() => false} catalogError={() => null} busy={() => false} onLoadCatalog={() => {}} onModel={() => {}} onEnableAll={() => {}} onAddModel={async () => true} />),
    changes: { toggle: (i) => info.set({ ...info(), enabled: { ...info().enabled, models: i % 2 ? range(n, (k) => `m${k}`) : range(n - 1, (k) => `m${k}`) } }) },
  };
}
function skills(n: number): Scene {
  const busy = signal(false);
  const list = range(n, (i) => ({ name: `skill-${i}`, path: `/work/p${i % 9}/skill-${i}`, folder: i % 9 ? `/work/p${i % 9}` : null, description: "What it does", enabled: true }));
  return {
    view: () => scroll(() => <SkillsPage machineId={() => "m"} agents={() => [{ id: "claude", name: "Claude Code" }]} agentsFailed={() => false} online={() => true} onList={async () => list.map((s) => ({ ...s }))} onSwitch={async () => {}} switching={() => busy()} failure={() => null} />),
    changes: { switching: () => busy.set(!busy()) },
  };
}
function workflows(n: number): Scene {
  const list = range(n, (i) => ({ name: `flow-${i}`, roles: range(4, (k) => ({ name: `role${k}`, agent: "claude", model: "m0", level: null })), prompt: "Do it", default: i === 0, builtin: false }));
  return { view: () => scroll(() => <WorkflowsPage machineId={() => "m"} online={() => true} onListWorkflows={async () => list as never} onListAgents={async () => ({ agents: [agent(30)], catalog: null })} catalog={() => agent(30).catalog ?? null} onSave={never} onDelete={never} />) };
}
function mcp(n: number): Scene {
  const servers = range(n, (i) => ({ name: `server-${i}`, server: { command: "npx", args: ["-y", `mcp-${i}`] } }));
  return { view: () => scroll(() => <McpPage machineId={() => "m"} online={() => true} onList={async () => ({ servers, revision: "r" })} onSave={never} onCheck={never} onListAgents={async () => ({ agents: [agent(3)], catalog: null })} />) };
}
function automations(n: number): Scene {
  const entry = (i: number): AutomationEntry =>
    ({
      automation: { id: `a${i}`, name: `Nightly ${i}`, prompt: "run", dir: `/work/p${i}`, agent: "claude", goal: false, rule: i % 2 ? { kind: "daily", at: "09:00", days: [1, 2, 3, 4, 5] } : { kind: "every", minutes: 30 }, enabled: true, creator: { kind: "person" } },
      next: START + (i % 160) * 3_600_000, later: i % 2 ? range(5, (k) => START + (k + 1) * 86_400_000) : [],
    }) as AutomationEntry;
  const entries = signal(range(n, entry));
  const list = signal<MachineSessions[]>([{ machine: { id: "m", name: "here", online: true }, sessions: range(n * 5, (i) => ({ ...session(i), automation: `a${i % n}` }) as Session) }]);
  return {
    view: () => (
      <AutomationsPage machines={list} entries={() => entries()} failure={() => null} halted={() => null} creating={signal<string | null>(null)} listed={list} onNew={() => null} agents={() => [agent(3)]} loadAgents={() => {}} agentsMissing={() => false}
        fresh={() => ({ dir: "/w", agent: "claude", model: null, permission: "auto" })} list={never} save={never} run={never} remove={never} openRun={() => {}} />
    ),
    changes: {
      push: (i) => entries.set(entries().map((e, k) => (k === i % n ? { ...e, next: (e.next ?? START) + 60_000 } : e))),
      session: (i) => list.set([{ ...list()[0], sessions: list()[0].sessions.map((s, k) => (k === (i * 7) % (n * 5) ? { ...s, rev: s.rev + 1 } : s)) }]),
    },
  };
}
function followups(n: number): Scene {
  const store = new FollowupStore();
  const ask = (i: number) => store.ask("m:s", `Question ${i}?`, async () => ({ text: `Answer **${i}** with \`code\` and some more words.`, tokens: 12 }));
  return {
    ready: async () => { for (let i = 0; i < n; i++) await ask(i); },
    view: () => <FollowupPanel target={() => TARGET} store={store} online={() => true} forkable={() => true} onAsk={never} agents={() => [agent(30)]} agent={() => "claude"} model={() => "m0"} level={() => null} levels={() => []} sendKey={() => null} />,
    changes: { key: () => store.setDraft("m:s", `${store.draft("m:s")}x`), ask: (i) => void ask(n + i) },
  };
}
const workers = (n: number): Scene => {
  const list = signal(range(n, (i) => ({ role: { name: `role-${i}`, agent: "claude", model: "m0", level: null } })));
  return { view: () => <WorkersPanel workers={list} agents={() => [agent(30)]} open={() => null} online={() => true} onOpen={() => {}} onBack={() => {}} flow={() => null} />, changes: { push: () => list.set(list().map((w) => ({ ...w }))) } };
};
function machines(n: number): Scene {
  const list = signal<MachineSessions[]>(range(n, (m) => ({ machine: { id: `m${m}`, name: `Machine ${m}`, online: m % 4 > 0 }, sessions: range(50, (i) => session(m * 100 + i)) })));
  return {
    view: () => <View style={{ width: 280, flex: 1 }}><SessionTree machines={list} selected={() => ({ machine: "m1", session: "s103", thread: "main" })} onSelect={() => {}} onNew={() => {}} onDelete={() => {}} onUpdate={async () => {}} /></View>,
    changes: { push: (i) => list.set(list().map((m, k) => (k === i % n ? { ...m, sessions: m.sessions.map((s, j) => (j === i % 50 ? { ...s, rev: s.rev + 1 } : s)) } : m))) },
  };
}

const SCENES: Record<string, (n: number, kind: string) => Scene> = {
  composer: (n, kind) => composer(kind, n), files: (n, kind) => files(kind, n), changes: (n, kind) => changes(kind, n), card, answer: (n, kind) => answer(kind, n), tool: (n, kind) => tool(kind, n),
  models, skills, workflows, mcp, automations, followups, workers, machines,
};

const done = signal("");
const lapped = signal("");
const scene = signal<Scene | null>(null);
const frame = () => new Promise<void>((next) => requestAnimationFrame(() => next()));
const at = (l: number[], q: number) => [...l].sort((a, b) => a - b)[Math.floor(l.length * q)]?.toFixed(1) ?? "-";
const spread = (l: number[]) => `${at(l, 0.5)}/${at(l, 0.95)}`;

/** The longest stretch the main thread went without coming back to a timer, since `lap` last read it. */
let longest = 0;
let last = performance.now();
const beat = () => {
  const now = performance.now();
  longest = Math.max(longest, now - last);
  last = now;
  setTimeout(beat, 0);
};
const lap = () => {
  const was = longest;
  longest = 0;
  return was;
};
const laps: number[] = [];
host.on("lap", () => void laps.push(lap()));
host.on<string>("laps", (name) => {
  lapped.set(`LAPS ${name} busy ${spread(laps.slice(1))} (${laps.length - 1})`);
  laps.length = 0;
});

void Storage.getItem("perf").then(async (perf) => {
  const [name, kind, count] = perf!.split(":");
  const made = SCENES[name](Number(count), kind);
  await made.ready?.();
  await frame();
  beat();
  lap();
  const t = performance.now();
  scene.set(made);
  const alone = performance.now() - t;
  for (let i = 0; i < 6; i++) await frame();
  let line = `DONE ${perf}: open ${alone.toFixed(0)} ms, busy ${lap().toFixed(0)}`;
  await new Promise((next) => setTimeout(next, 700));
  line += `, after ${lap().toFixed(0)}`;
  for (const [what, change] of Object.entries(made.changes ?? {})) {
    const [own, busy]: number[][] = [[], []];
    const n = 40;
    for (let i = 0; i < n; i++) {
      await frame();
      await new Promise((next) => setTimeout(next, 0));
      lap();
      const s = performance.now();
      change(i);
      own.push(performance.now() - s);
      for (let k = 0; k < 3; k++) await frame();
      busy.push(lap());
    }
    line += ` | ${what} ${spread(own)} ms, busy ${spread(busy)}`;
    if (made.settle?.includes(what)) {
      await new Promise((next) => setTimeout(next, 800));
      line += `, stored ${lap().toFixed(1)}`;
    }
  }
  done.set(line);
});

mount(() => (
  <Window id="main" title="big perf">
    <View class="flex-1">
      <Text>{done()}</Text>
      <Text>{lapped()}</Text>
      <View testID="scene" class="flex-1" style={{ minHeight: 0 }}>{scene()?.view() ?? null}</View>
    </View>
  </Window>
));
