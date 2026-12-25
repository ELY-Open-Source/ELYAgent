import { host, mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import { Failed, type Head, headAfter, NO_HEAD } from "../net/core";
import type { Status } from "../protocol/Status";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { space, type } from "../ui/tokens";
import { Flow } from "./Flow";

let seq = 0;
const at = (event: Record<string, unknown>) => ({ seq: ++seq, at: 0, ...event }) as ThreadEvent;

const BLOCKS: ThreadEvent[] = [
  at({ type: "user", text: "Fix the login timeout" }),
  at({ type: "status", status: "running" }),
  at({ type: "text", text: "Looking at " }),
  at({ type: "text", text: "**auth.rs** first." }),
  at({ type: "tool", id: "t1", title: "Read auth.rs", kind: "read", status: "in_progress", input: { path: "src/auth.rs" } }),
  at({ type: "tool", id: "t1", status: "completed", output: "fn refresh() {}" }),
  at({ type: "consult", role: "reviewer", ms: 75_000 }),
  at({ type: "tool", id: "t2", title: "", kind: "execute", status: "failed", content: [{ type: "content", content: { type: "text", text: "exit 1" } }] }),
  at({ type: "error", message: "no progress in 3 turns", kind: "no_progress" }),
  at({ type: "status", status: "stuck" }),
];

/** Bold, and code where the text around it is bold: in a heading, in strong text and in a table's head. */
const MARKDOWN: ThreadEvent[] = [at({ type: "text", text: "# Title `alpha`\n\n**Bold `beta`** plain `gamma` <kbd>Esc</kbd>\n\n| Column `delta` |\n| --- |\n| cell |\n" })];

const FAILED: ThreadEvent[] = [at({ type: "user", text: "Go" }), at({ type: "error", message: "agent exited with code 1", kind: "agent" }), at({ type: "status", status: "stuck" })];

const SANITIZED: ThreadEvent[] = [
  at({ type: "user", text: "Check build and logs" }),
  at({
    type: "tool",
    id: "m1",
    title: "set -e\ncargo clippy --all-targets\ncargo test",
    kind: "execute",
    status: "completed",
    input: { command: "set -e\ncargo test", description: "Run Core lint and tests" },
    output: "ok",
  }),
  at({
    type: "tool",
    id: "m2",
    title: "\n  \n  git status --short\n  git diff --stat",
    kind: "search",
    status: "completed",
    input: { command: "git status" },
    output: "clean",
  }),
];

/** A finished turn that ends in a reply, then a turn that runs a command now. */
const WORK: ThreadEvent[] = [
  at({ type: "user", text: "Ship it" }),
  at({ type: "thought", text: "Plan ", at: 1_000 }),
  at({ type: "thought", text: "the change", at: 1_500 }),
  at({ type: "tool", id: "w1", title: "Read pay.rs", kind: "read", status: "completed", at: 2_000 }),
  at({ type: "text", text: "Editing now.", at: 3_000 }),
  at({ type: "tool", id: "w2", title: "Edit pay.rs", kind: "edit", status: "completed", at: 5_000 }),
  at({ type: "tool", id: "w3", title: "cargo build", kind: "execute", status: "failed", at: 8_000 }),
  at({ type: "text", text: "Done, tests pass.", at: 72_000 }),
  at({ type: "usage", tokens: 1_249_754, input: 12, cached_read: 968_957, cached_write: 267_011, output: 13_774, thought: 0, at: 72_000 }),
  at({ type: "user", text: "Again", at: 80_000 }),
  at({ type: "tool", id: "w4", title: "cargo test", kind: "execute", status: "in_progress", at: 81_000 }),
].map((e, i) => ({ ...e, seq: i + 1, at: Date.now() - 85_000 + e.at }));

/** One turn of 600 calls, far more than a page. */
const TURN: ThreadEvent[] = [{ type: "user", text: "Do it all" }, ...Array.from({ length: 600 }, (_, i) => ({ type: "tool", id: `call${i + 1}`, title: `Read ${i + 1}.rs`, kind: "read", status: "completed" }))].map((e, i) => ({ ...e, seq: i + 1, at: 0 }) as ThreadEvent);

/** A turn whose call starts on the page before the one with its update and reply. */
const SPLIT: ThreadEvent[] = [
  { type: "user", text: "Build it" },
  { type: "tool", id: "c1", title: "cargo build", kind: "execute", status: "in_progress", input: { command: "cargo build" } },
  { type: "text", text: "Compiling." },
  { type: "tool", id: "c1", title: "Build", status: "completed", output: "built" },
  { type: "text", text: "Built." },
].map((e, i) => ({ ...e, seq: i + 1, at: i * 1_000 }) as ThreadEvent);

/** A turn stuck with a call that never got its last update. */
const STALE: ThreadEvent[] = [
  { type: "user", text: "Run it" },
  { type: "tool", id: "s1", title: "cargo run", kind: "execute", status: "in_progress" },
  { type: "error", message: "agent exited with code 1", kind: "agent" },
  { type: "status", status: "stuck" },
].map((e, i) => ({ ...e, seq: i + 1, at: 0 }) as ThreadEvent);

/** 60 user messages: the flow starts with the newest 30 and reads the first 30 when scrolled near the top. */
const LONG: ThreadEvent[] = Array.from({ length: 60 }, (_, i) => ({ seq: i + 1, at: 0, type: "user", text: `message ${i + 1}` }) as ThreadEvent);

/** A user message, then 600 short chunks of one reply: every page of 200 joins into one row that fits the window. */
const MERGED: ThreadEvent[] = [
  { seq: 1, at: 0, type: "user", text: "first message" } as ThreadEvent,
  ...Array.from({ length: 600 }, (_, i) => ({ seq: i + 2, at: 0, type: "text", text: i === 0 ? "early " : "x" }) as ThreadEvent),
];

/** 600 paragraphs of one reply: the newest page alone is one row several viewports tall. */
const TALL: ThreadEvent[] = Array.from({ length: 600 }, (_, i) => ({ seq: i + 1, at: 0, type: "text", text: `paragraph ${i + 1}\n\n` }) as ThreadEvent);

/** Two replies of paragraphs: the page before the newest brings the second question and the start of its reply, which joins the newest page's row at index 1. */
const MIXED: ThreadEvent[] = Array.from(
  { length: 600 },
  (_, i) => ({ seq: i + 1, at: 0, ...(i === 0 || i === 200 ? { type: "user", text: `question ${i + 1}` } : { type: "text", text: `paragraph ${i + 1}\n\n` }) }) as ThreadEvent,
);

/** The page before the newest brings 180 questions, taller than the window, and then the start of the reply that joins the newest page's row. */
const CROWD: ThreadEvent[] = Array.from(
  { length: 600 },
  (_, i) => ({ seq: i + 1, at: 0, ...(i < 380 ? { type: "user", text: `question ${i + 1}` } : { type: "text", text: `paragraph ${i + 1}\n\n` }) }) as ThreadEvent,
);

const step = (content: string, status: string) => ({ content, priority: "medium", status });

/** Four numbered turns: a plan, a reply, an agent error and Goal done in the first, then turns whose changes read empty, find no git, and fail. */
seq = 0;
const TIMELINE: ThreadEvent[] = [
  at({ type: "user", text: "Ship it", turn: 1 }),
  at({ type: "plan", steps: [step("Edit the config", "in_progress"), step("Run the tests", "pending")] }),
  at({ type: "tool", id: "e1", title: "Edit config", kind: "edit", status: "completed" }),
  at({ type: "plan", steps: [step("Edit the config", "completed"), step("Run the tests", "in_progress"), step("Write notes", "pending")] }),
  at({ type: "thought", text: "Tests next." }),
  at({ type: "text", text: "Shipped." }),
  at({ type: "error", message: "rate limited by upstream", kind: "agent" }),
  at({ type: "status", status: "done" }),
  at({ type: "user", text: "Again", turn: 2 }),
  at({ type: "tool", id: "e2", title: "Edit", kind: "edit", status: "completed" }),
  at({ type: "user", text: "Third", turn: 3 }),
  at({ type: "tool", id: "e3", title: "Edit", kind: "edit", status: "completed" }),
  at({ type: "user", text: "Fourth", turn: 4 }),
  at({ type: "tool", id: "e4", title: "Edit", kind: "edit", status: "completed" }),
  at({ type: "text", text: "Done." }),
  at({ type: "status", status: "waiting" }),
];

const TURN_DIFF = [
  "diff --git a/src/a.rs b/src/a.rs",
  "--- a/src/a.rs",
  "+++ b/src/a.rs",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
  "diff --git a/README.md b/README.md",
  "--- a/README.md",
  "+++ b/README.md",
  "@@ -1 +1,2 @@",
  " title",
  "+line",
  "diff --git a/win.txt b/win.txt",
  "--- a/win.txt",
  "+++ b/win.txt",
  "@@ -1 +1 @@",
  "-hello\r",
  "+hello",
  "",
].join("\n");

/** A Goal turn that fails, then its retry: Core writes the retry's running status with its number and no user message. */
seq = 0;
const RETRY: ThreadEvent[] = [
  at({ type: "user", text: "Keep going", turn: 7 }),
  at({ type: "status", status: "running", turn: 7 }),
  at({ type: "tool", id: "r1", title: "Edit", kind: "edit", status: "completed" }),
  at({ type: "error", message: "agent exited", kind: "agent" }),
  at({ type: "status", status: "running", turn: 8 }),
  at({ type: "tool", id: "r2", title: "Edit again", kind: "edit", status: "completed" }),
  at({ type: "text", text: "Fixed." }),
  at({ type: "status", status: "waiting" }),
];

/** Turn 1 changed three files, turn 2 none, turn 3 ran outside git, turn 4's diff is too large, and turns 7 and 8 changed a file each; with `drop` the first read fails to write before Core is seen gone, with `early` turn 7's next checkpoint is missing at first, and with `slow` that answer takes 400 ms. */
const turnDiff = async (turn: number): Promise<string> => {
  reads.set([...reads(), turn]);
  // Core answers in calls of its own, never hundreds of reads in one.
  if (reads().length % 50 === 0) await new Promise((next) => setTimeout(next, 0));
  if (queued) {
    const wait = queued;
    queued = null;
    return wait.then(() => "");
  }
  if (drop) {
    drop = false;
    return Promise.reject(new Error("write failed: socket closed"));
  }
  if (early && turn === 7) {
    early = false;
    const missing = new Failed({ kind: "no_checkpoint", message: "no checkpoint 8 in this session" });
    return slow ? new Promise((_, reject) => setTimeout(() => reject(missing), 400)) : Promise.reject(missing);
  }
  if (turn === 1 || turn === 7 || turn === 8) return Promise.resolve(turn === 1 ? TURN_DIFF : TURN_DIFF.split("diff --git a/README.md")[0]);
  if (turn === 2) return Promise.resolve("");
  if (turn === 3) return Promise.reject(new Failed({ kind: "no_git", message: "not a git work tree" }));
  return Promise.reject(new Failed({ kind: "too_large", message: "diff is 5000000 bytes, over 4194304" }));
};
const reads = signal<number[]>([]);
const online = signal(true);
let drop = false;
let early = false;
let slow = false;
/** With `turns-queued`, the first read of changes waits for the release button, so the others stay queued. */
let queued: Promise<void> | null = null;

/** One opened call of each view: a command that exited 2, a file edit, a search, a failed edit, a read, and a command with 2001 lines of output. */
const KINDS: ThreadEvent[] = [
  { type: "user", text: "Look around" },
  { type: "tool", id: "k1", title: "cargo test", kind: "execute", status: "failed", input: { command: "cargo test" }, output: "Exit code 2\nerror: 1 test failed" },
  { type: "tool", id: "k2", title: "Edit a.rs", kind: "edit", status: "completed", content: [{ type: "diff", path: "src/a.rs", oldText: "fn a() {}", newText: "fn a() {}\nfn b() {}" }], output: "ok" },
  { type: "tool", id: "k3", title: "Find", kind: "search", status: "completed", input: { pattern: "**/*.rs" }, output: "src/a.rs" },
  { type: "tool", id: "k4", title: "Edit b.rs", kind: "edit", status: "failed", content: [{ type: "diff", path: "src/b.rs", oldText: "x", newText: "y" }], output: "file changed on disk" },
  { type: "tool", id: "k5", title: "Read", kind: "read", status: "completed", input: { file_path: "src/A.rs" }, output: "upper" },
  { type: "tool", id: "k6", title: "seq 2001", kind: "execute", status: "completed", input: { command: "seq 2001" }, output: Array.from({ length: 2001 }, (_, i) => `${i + 1}`).join("\n") },
  { type: "tool", id: "k7", title: "echo hello", kind: "execute", status: "in_progress", input: { command: "echo hello" }, content: [{ type: "terminal", terminalId: "k7" }], at: 1000 },
  { type: "tool", id: "k7", terminal: "hello\n", at: 1500 },
  { type: "tool", id: "k7", status: "completed", exit: 0, at: 4200 },
].map((e, i) => ({ at: 0, ...e, seq: i + 1 }) as ThreadEvent);

/** Enough one-line messages for the ones far above the viewport to be dropped, and more to come. */
const GROWING = Array.from({ length: 1600 }, (_, i) => ({ seq: i + 1, at: 0, type: "user", text: `line ${i + 1}` }) as ThreadEvent);
/** Turns of a message and an edit, numbered from 10, whose changes are too large to show. */
const TURNS = Array.from({ length: 700 }, (_, i) => ({ seq: i + 1, at: 0, ...(i % 2 ? { type: "tool", id: `e${i}`, title: "Edit", kind: "edit", status: "completed" } : { type: "user", text: `ask ${i / 2 + 10}`, turn: i / 2 + 10 }) }) as ThreadEvent);

const PAGES: Record<string, { all: ThreadEvent[]; page: number }> = {
  long: { all: LONG, page: 30 },
  merged: { all: MERGED, page: 200 },
  tall: { all: TALL, page: 200 },
  mixed: { all: MIXED, page: 200 },
  crowd: { all: CROWD, page: 200 },
  split: { all: SPLIT, page: 3 },
  turn: { all: TURN, page: 200 },
};

/** A finished turn that ends in an answer and its changes. */
const CLOSED: ThreadEvent[] =
  [
    { type: "user", text: "Ship it", turn: 7 },
    { type: "tool", id: "e", title: "Edit", kind: "edit", status: "completed" },
    { type: "text", text: "Shipped." },
    { type: "status", status: "waiting" },
  ].map((e, i) => ({ ...e, seq: i + 1, at: i * 1_000 }) as ThreadEvent);

/** One finished turn of two messages for the message actions; the scenario's suffix picks how Core answers. */
seq = 0;
const ACTIONS: ThreadEvent[] = [at({ type: "user", text: "Ship it", turn: 1 }), at({ type: "user", text: "Also the docs", turn: 1 }), at({ type: "status", status: "running", turn: 1 }), at({ type: "text", text: "Shipped." }), at({ type: "status", status: "waiting" })];
const actions = signal<"none" | "git" | "plain" | "refuse" | "lacking" | "lost" | "rewind-lost" | "undo-fails" | "race" | "partly">("none");
/** Core's published rewind: set by a rewind, cleared by an undo or the next prompt. */
const rewoundTurn = signal<number | null>(null);
const partly = signal(false);
const did = signal<string[]>([]);

function Fixture() {
  const events = signal<readonly ThreadEvent[]>([]);
  const status = signal<Status | null>(null);
  const retryAt = signal<number | null>(null);
  const limitWait = signal<boolean | undefined>(undefined);
  const opened = signal("none");
  const continued = signal(0);
  const older = signal(0);
  let paged: { all: ThreadEvent[]; page: number } | null = null;
  /** With a `-held` scenario, each older page waits for the release button before it arrives. */
  let held = false;
  let release: (() => void) | null = null;
  Storage.getItem("scenario").then((scenario) => {
    held = !!scenario?.endsWith("-held");
    const v = held ? scenario!.slice(0, -"-held".length) : scenario;
    if (v === "blocks") {
      events.set(BLOCKS);
      status.set("stuck");
    } else if (v === "markdown") {
      events.set(MARKDOWN);
      status.set("waiting");
    } else if (v === "failed") {
      events.set(FAILED);
      status.set("stuck");
    } else if (v === "sanitized") {
      events.set(SANITIZED);
      status.set("waiting");
    } else if (v === "work") {
      events.set(WORK);
      status.set("running");
    } else if (v === "timeline") {
      events.set(TIMELINE);
      status.set("waiting");
    } else if (v === "timeline-drop") {
      drop = true;
      events.set(TIMELINE);
      status.set("waiting");
    } else if (v === "retry") {
      events.set(RETRY);
      status.set("waiting");
    } else if (v === "retry-wait") {
      events.set(RETRY.slice(0, 5));
      status.set("running");
      retryAt.set(new Date(2026, 11, 17, 14, 30).getTime());
    } else if (v === "limit-wait" || v === "limit-wait-false") {
      events.set(RETRY.slice(0, 5));
      status.set("running");
      limitWait.set(v === "limit-wait");
      retryAt.set(Date.now() + 2 * 3_600_000);
    } else if (v === "retry-early" || v === "retry-slow") {
      early = true;
      slow = v === "retry-slow";
      events.set(RETRY.slice(0, 7));
      status.set("running");
    } else if (v === "timeline-running") {
      events.set(TIMELINE.slice(0, 5));
      status.set("running");
    } else if (v === "closed") {
      actions.set("git");
      events.set(CLOSED);
      status.set("waiting");
    } else if (v?.startsWith("actions")) {
      actions.set(v === "actions" ? "git" : (v.slice("actions-".length) as ReturnType<typeof actions>));
      events.set(ACTIONS);
      status.set("waiting");
    } else if (v === "kinds") {
      events.set(KINDS);
      status.set("waiting");
    } else if (v === "worker") {
      events.set(WORK);
    } else if (v === "stale") {
      events.set(STALE);
      status.set("stuck");
    } else if (v === "offline") {
      online.set(false);
      events.set(BLOCKS);
      status.set("stuck");
    } else if (v === "growing") {
      paged = { all: GROWING, page: 200 };
      events.set(GROWING.slice(0, 700));
      status.set("waiting");
    } else if (v === "turns" || v === "turns-queued") {
      if (v === "turns-queued") queued = new Promise((done) => (release = done));
      paged = { all: TURNS, page: 200 };
      events.set(TURNS);
      status.set("waiting");
    } else if (v && PAGES[v.replace(/-offline$/, "")]) {
      online.set(!v.endsWith("-offline"));
      paged = PAGES[v.replace(/-offline$/, "")];
      events.set(paged.all.slice(-paged.page));
      status.set("waiting");
    }
  });
  let head: Head = NO_HEAD;
  const trim = (seq: number) => {
    const cut = events().findIndex((e) => e.seq === seq);
    head = headAfter(head, events().slice(0, cut));
    events.set(events().slice(cut));
  };
  const peak = signal(0);
  const grow = (n: number) => {
    const last = events().at(-1)!.seq;
    events.set([...events(), ...GROWING.slice(last, last + n)]);
    peak.set(Math.max(peak(), events().length));
    return last < GROWING.length;
  };
  /** How often Flow asked whether there is more, shown on press, so a runaway loop of reads shows as a count. */
  let asks = 0;
  const shownAsks = signal(0);
  /** Host `probe` lays a text out alone in the retry line's style, out of the flow, for the width it takes uncut. */
  const probe = signal<string | null>(null);
  host.on<string>("probe", (text) => probe.set(text));
  const more = () => {
    asks += 1;
    return paged !== null && (events()[0]?.seq ?? 1) > 1;
  };
  const loadOlder = async (ready: () => Promise<void>) => {
    older.set(older() + 1);
    if (!paged) return;
    if (held) await new Promise<void>((done) => (release = done));
    await ready();
    const start = paged.all.findIndex((e) => e.seq === events()[0]?.seq);
    events.set([...paged.all.slice(Math.max(0, start - paged.page), start), ...events()]);
  };
  return (
    <View class="flex-1 flex-row bg-background">
      <View class="flex-1">
        <Flow events={events} status={status} retryAt={retryAt} limitWait={limitWait} onOpen={(role) => opened.set(role)} online={online} onContinue={() => continued.set(continued() + 1)} onOlder={loadOlder} more={more} head={() => head} onTrim={trim}
          turnDiff={turnDiff}
          onQuote={(text) => did.set([...did(), `quote ${text}`])}
          onEdit={(text) => did.set([...did(), `edit ${text}`])}
          onRewind={async (turn) => {
            if (actions() === "refuse") throw new Failed({ kind: "running", message: "session s1 is running" });
            if (actions() === "lacking") throw new Failed({ kind: "no_checkpoint", message: "no checkpoint for turn 1" });
            did.set([...did(), `rewind ${turn}`]);
            rewoundTurn.set(turn);
            partly.set(actions() === "partly");
            if (actions() === "partly") throw new Failed({ kind: "git", message: "b.txt is locked" });
            if (actions() === "race") {
              rewoundTurn.set(null);
              events.set([...events(), at({ type: "status", status: "running", turn: 2 })]);
            }
            if (actions() === "rewind-lost") throw new Error("socket closed");
          }}
          onUndo={async () => {
            did.set([...did(), "undo"]);
            if (actions() === "undo-fails") throw new Failed({ kind: "git", message: "git restore failed" });
            rewoundTurn.set(null);
            partly.set(false);
            if (actions() === "lost") throw new Error("socket closed");
          }}
          rewound={rewoundTurn}
          partly={partly}
          checkpoints={() => actions() !== "none" && actions() !== "plain"}
        />
      </View>
      {probe() !== null ? (
        <View style={{ position: "absolute", left: 0, top: 0, opacity: 0 }}>
          <Text testID="line-probe" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>{probe()}</Text>
        </View>
      ) : null}
      <View style={{ width: 160, padding: space(4), gap: space(2) }}>
        <Text class="text-foreground">{`opened:${opened()}`}</Text>
        <Text class="text-foreground">{`continue:${continued()}`}</Text>
        <Text class="text-foreground">{`older:${older()}`}</Text>
        <Text class="text-foreground">{`peak:${peak()}`}</Text>
        <Text class="text-foreground">{`held:${events()[0]?.seq ?? 0}-${events().at(-1)?.seq ?? 0}`}</Text>
        <Text class="text-foreground">{`reads:${reads().join(",")}`}</Text>
        <Text class="text-foreground">{`did:${did().join(",")}`}</Text>
        <View testID="run" role="button" onPress={() => {
          events.set([...events(), at({ type: "status", status: "running", turn: 2 })]);
          rewoundTurn.set(null);
          status.set("running");
        }}>
          <Text class="text-foreground">run</Text>
        </View>
        <View testID="finish" role="button" onPress={() => {
          events.set(early || reads().includes(7) ? RETRY : TIMELINE.slice(0, 8));
          status.set("waiting");
        }}>
          <Text class="text-foreground">finish</Text>
        </View>
        <View testID="grow" role="button" onPress={() => grow(100)}>
          <Text class="text-foreground">grow</Text>
        </View>
        <View testID="stream" role="button" onPress={() => {
          const timer = setInterval(() => (grow(10) ? undefined : clearInterval(timer)), 50);
        }}>
          <Text class="text-foreground">stream</Text>
        </View>
        <View testID="disconnect" role="button" onPress={() => online.set(false)}>
          <Text class="text-foreground">disconnect</Text>
        </View>
        <View testID="count-asks" role="button" onPress={() => shownAsks.set(asks)}>
          <Text class="text-foreground">{`asks:${shownAsks()}`}</Text>
        </View>
        <View testID="release-older" role="button" onPress={() => release?.()}>
          <Text class="text-foreground">release</Text>
        </View>
        <View testID="reconnect" role="button" onPress={() => online.set(true)}>
          <Text class="text-foreground">reconnect</Text>
        </View>
      </View>
    </View>
  );
}

mount(() => (
  <Window id="main" title="Flow">
    <Fixture />
  </Window>
));
