import { mount, signal, Storage, Text, View } from "nsh";
import { Window } from "nsh/desktop";
import type { Status } from "../protocol/Status";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { space } from "../ui/tokens";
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
  at({ type: "tool", id: "t2", kind: "execute", status: "failed", content: [{ type: "content", content: { type: "text", text: "exit 1" } }] }),
  at({ type: "error", message: "no progress in 3 turns", kind: "no_progress" }),
  at({ type: "status", status: "stuck" }),
];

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

/** A finished turn whose work ends in a reply, then a turn that runs a command now. */
const WORK: ThreadEvent[] = [
  at({ type: "user", text: "Ship it" }),
  at({ type: "thought", text: "Plan ", at: 1_000 }),
  at({ type: "thought", text: "the change", at: 1_500 }),
  at({ type: "tool", id: "w1", title: "Read pay.rs", kind: "read", status: "completed", at: 2_000 }),
  at({ type: "text", text: "Editing now.", at: 3_000 }),
  at({ type: "tool", id: "w2", title: "Edit pay.rs", kind: "edit", status: "completed", at: 5_000 }),
  at({ type: "tool", id: "w3", title: "cargo build", kind: "execute", status: "failed", at: 8_000 }),
  at({ type: "text", text: "Done, tests pass.", at: 72_000 }),
  at({ type: "user", text: "Again", at: 80_000 }),
  at({ type: "tool", id: "w4", title: "cargo test", kind: "execute", status: "in_progress", at: 81_000 }),
].map((e, i) => ({ ...e, seq: i + 1 }));

/** A turn whose call starts on the page before the one with its update and reply. */
const SPLIT: ThreadEvent[] = [
  { type: "user", text: "Build it" },
  { type: "tool", id: "c1", title: "cargo build", kind: "execute", status: "in_progress", input: { command: "cargo build" } },
  { type: "text", text: "Compiling." },
  { type: "tool", id: "c1", status: "completed", output: "built" },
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

/** One opened call of each view: a command that exited 2, a file edit, a search, a failed edit, a read, and a command with 2001 lines of output. */
const KINDS: ThreadEvent[] = [
  { type: "user", text: "Look around" },
  { type: "tool", id: "k1", title: "cargo test", kind: "execute", status: "failed", input: { command: "cargo test" }, output: "Exit code 2\nerror: 1 test failed" },
  { type: "tool", id: "k2", title: "Edit a.rs", kind: "edit", status: "completed", content: [{ type: "diff", path: "src/a.rs", oldText: "fn a() {}", newText: "fn a() {}\nfn b() {}" }], output: "ok" },
  { type: "tool", id: "k3", title: "Find", kind: "search", status: "completed", input: { pattern: "**/*.rs" }, output: "src/a.rs" },
  { type: "tool", id: "k4", title: "Edit b.rs", kind: "edit", status: "failed", content: [{ type: "diff", path: "src/b.rs", oldText: "x", newText: "y" }], output: "file changed on disk" },
  { type: "tool", id: "k5", title: "Read", kind: "read", status: "completed", input: { file_path: "src/A.rs" }, output: "upper" },
  { type: "tool", id: "k6", title: "seq 2001", kind: "execute", status: "completed", input: { command: "seq 2001" }, output: Array.from({ length: 2001 }, (_, i) => `${i + 1}`).join("\n") },
].map((e, i) => ({ ...e, seq: i + 1, at: 0 }) as ThreadEvent);

const PAGES: Record<string, { all: ThreadEvent[]; page: number }> = {
  long: { all: LONG, page: 30 },
  merged: { all: MERGED, page: 200 },
  tall: { all: TALL, page: 200 },
  mixed: { all: MIXED, page: 200 },
  work: { all: WORK, page: 8 },
  split: { all: SPLIT, page: 3 },
};

function Fixture() {
  const events = signal<readonly ThreadEvent[]>([]);
  const status = signal<Status | null>(null);
  const opened = signal("none");
  const continued = signal(0);
  const older = signal(0);
  const online = signal(true);
  let paged: { all: ThreadEvent[]; page: number } | null = null;
  Storage.getItem("scenario").then((v) => {
    if (v === "blocks") {
      events.set(BLOCKS);
      status.set("stuck");
    } else if (v === "failed") {
      events.set(FAILED);
      status.set("stuck");
    } else if (v === "sanitized") {
      events.set(SANITIZED);
      status.set("waiting");
    } else if (v === "work") {
      events.set(WORK);
      status.set("running");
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
    } else if (v && PAGES[v.replace(/-offline$/, "")]) {
      online.set(!v.endsWith("-offline"));
      paged = PAGES[v.replace(/-offline$/, "")];
      events.set(paged.all.slice(-paged.page));
      status.set("waiting");
    }
  });
  const more = () => paged !== null && (events()[0]?.seq ?? 1) > 1;
  const loadOlder = async () => {
    older.set(older() + 1);
    if (!paged) return;
    const start = paged.all.findIndex((e) => e.seq === events()[0]?.seq);
    events.set([...paged.all.slice(Math.max(0, start - paged.page), start), ...events()]);
  };
  return (
    <View class="flex-1 flex-row bg-background">
      <View class="flex-1">
        <Flow events={events} status={status} onOpen={(role) => opened.set(role)} online={online} onContinue={() => continued.set(continued() + 1)} onOlder={loadOlder} more={more} />
      </View>
      <View style={{ width: 160, padding: space(4), gap: space(2) }}>
        <Text class="text-foreground">{`opened:${opened()}`}</Text>
        <Text class="text-foreground">{`continue:${continued()}`}</Text>
        <Text class="text-foreground">{`older:${older()}`}</Text>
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
