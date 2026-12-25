import { expect, test } from "nsh/test";
import { headAfter, NO_HEAD } from "../net/core";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { answered, BlockCache, blocks, clip, CLIP_CHARS, CLIP_LINES, contentText, DIFF_LINES, duration, isOpener, quoted, recap, rows, stuckReason, titleIsCommand, toolFacts, toolGlyph, toolTitle, toolView } from "./model";

let seq = 0;
const ev = (event: Record<string, unknown>) => ({ seq: ++seq, at: 0, ...event }) as ThreadEvent;

test("text chunks of one reply join; a status, tool call or user message ends the reply", () => {
  seq = 0;
  const out = blocks([
    ev({ type: "user", text: "hi" }),
    ev({ type: "text", text: "a" }),
    ev({ type: "text", text: "b" }),
    ev({ type: "status", status: "waiting" }),
    ev({ type: "text", text: "c" }),
    ev({ type: "tool", id: "t", title: "x" }),
    ev({ type: "text", text: "d" }),
  ]);
  expect(out.map((b) => [b.type, b.key, "text" in b ? b.text : ""])).toEqual([
    ["user", "user:1", "hi"],
    ["text", "text:2", "ab"],
    ["text", "text:5", "c"],
    ["tool", "tool:6", ""],
    ["text", "text:7", "d"],
  ]);
});

test("tool updates merge into the call where it started, leaving out fields they do not send", () => {
  seq = 0;
  const out = blocks([
    ev({ type: "tool", id: "t", title: "Read a", kind: "read", status: "in_progress", input: { path: "a" } }),
    ev({ type: "consult", role: "reviewer", ms: 1200 }),
    ev({ type: "tool", id: "t", title: null, status: "completed", output: "body" }),
  ]);
  expect(out.length).toBe(2);
  expect(out[0]).toEqual({ type: "tool", key: "tool:1", tool: { id: "t", title: "Read a", kind: "read", status: "completed", input: { path: "a" }, output: "body" }, first: 1, last: 3, start: 0, end: 0 });
  expect(out[1]).toEqual({ type: "consult", key: "consult:2", role: "reviewer", ms: 1200, first: 2 });
});

test("the stuck reason is the last error: its own copy for known kinds, the raw message otherwise", () => {
  seq = 0;
  expect(stuckReason([ev({ type: "error", message: "x", kind: "store" }), ev({ type: "error", message: "late", kind: "no_progress" })])).toEqual({ key: "flow.stuck.no_progress", detail: null, seq: 2 });
  expect(stuckReason([ev({ type: "error", message: "Authentication required", kind: "needs_login" })])).toEqual({
    key: "flow.stuck.needs_login",
    detail: "Authentication required",
    seq: 3,
  });
  expect(stuckReason([ev({ type: "error", message: "boom" })])).toEqual({ key: "flow.stuck.failed", detail: "boom", seq: 4 });
  expect(stuckReason([ev({ type: "user", text: "hi" })])).toBeNull();
});

test("durations under a minute are seconds, longer ones minutes and seconds", () => {
  expect(duration(400)).toEqual({ key: "time.seconds", values: { s: 0 } });
  expect(duration(59_400)).toEqual({ key: "time.seconds", values: { s: 59 } });
  expect(duration(75_000)).toEqual({ key: "time.minutes", values: { m: 1, s: 15 } });
});

test("tool content blocks show their text, a diff its path, removed and added lines", () => {
  expect(contentText([{ type: "content", content: { type: "text", text: "out" } }, { type: "diff", path: "a.rs", newText: "fn a() {}" }])).toBe("out\na.rs\n+ fn a() {}");
  expect(contentText([{ type: "diff", path: "settings.txt", oldText: "port=8080", newText: "" }])).toBe("settings.txt\n- port=8080");
  expect(contentText([{ type: "diff", path: "b.rs", oldText: "x\ny", newText: "z" }])).toBe("b.rs\n- x\n- y\n+ z");
});

test("titleIsCommand is true only when the title the agent sent is the whole command and is what shows", () => {
  const is = (title: string | undefined, input: unknown, kind: "execute" | "read" = "execute") => titleIsCommand({ id: "t", title, kind, input } as Parameters<typeof titleIsCommand>[0]);
  expect([is("cargo test", { command: "cargo test" }), is("`echo \\`date\\``", { command: "echo `date`" }), is("set -e\r\ncargo test", { command: "set -e\ncargo test" })]).toEqual([true, true, true]);
  expect(is(undefined, { command: 'echo "Run Core tests" && cargo test', description: "Run Core tests" })).toBe(false);
  expect(is(undefined, { command: 'git log --grep="Run command"' })).toBe(false);
  expect(is("Run Core tests", { command: "cat <<EOF\nRun Core tests\nEOF" })).toBe(false);
  expect(is("set -e\ncargo test", { command: "set -e\ncargo test", description: "Run Core tests" })).toBe(false);
  expect(is("cargo test\n", { command: "cargo test\n", description: "Run Core tests" })).toBe(false);
  expect([is("Terminal", undefined), is("cargo test", { command: "cargo test" }, "read")]).toEqual([false, false]);
});

test("toolTitle keeps single-line titles, prefers input.description for multi-line titles, then first non-empty line, else fallback", () => {
  expect(toolTitle({ id: "1", title: "  Read auth.rs  " }, "Read")).toBe("Read auth.rs");
  expect(toolTitle({ id: "2", title: "set -e\ncargo test\n", input: { description: "Run Core tests" } }, "Run command")).toBe("Run Core tests");
  expect(toolTitle({ id: "3", title: "set -e\ncargo test\n", input: { description: "  First line\nSecond line" } }, "Run command")).toBe("First line");
  expect(toolTitle({ id: "4", title: "\n   \n  cargo clippy\n  cargo test", input: { command: "x" } }, "Run command")).toBe("cargo clippy");
  expect(toolTitle({ id: "5", title: "a\nb", input: { description: "   \n  " } }, "Run command")).toBe("a");
  expect(toolTitle({ id: "6", title: "\n  \n", input: ["not-an-object"] }, "Run command")).toBe("Run command");
  expect(toolTitle({ id: "7", title: null, input: { description: "Inspect repo" } }, "Other tool")).toBe("Inspect repo");
  expect(toolTitle({ id: "8", title: null, input: null }, "Run command")).toBe("Run command");
  expect(toolTitle({ id: "9", title: "one\rtwo" }, "Run command")).toBe("one");
  expect(toolTitle({ id: "10", title: "a\rb", input: { description: "first\rsecond" } }, "Run command")).toBe("first");
});

test("toolGlyph maps every tool kind to an Orthographic icon glyph", () => {
  expect(toolGlyph("read")).toBe("file");
  expect(toolGlyph("edit")).toBe("edit");
  expect(toolGlyph("delete")).toBe("trash");
  expect(toolGlyph("move")).toBe("arrowRight");
  expect(toolGlyph("search")).toBe("search");
  expect(toolGlyph("execute")).toBe("command");
  expect(toolGlyph("think")).toBe("flash");
  expect(toolGlyph("fetch")).toBe("link");
  expect(toolGlyph("switch_mode")).toBe("loop");
  expect(toolGlyph("other")).toBe("grid");
  expect(toolGlyph(undefined)).toBe("grid");
});

test("BlockCache keeps earlier block references on streaming append and rebuilds cleanly on prepend or trim", () => {
  seq = 0;
  const cache = new BlockCache();
  const u1 = ev({ type: "user", text: "first" });
  const t1 = ev({ type: "text", text: "hello" });
  const t2 = ev({ type: "text", text: " world" });
  const b1 = cache.update([u1, t1]);
  const b2 = cache.update([u1, t1, t2]);
  expect(b2[0]).toBe(b1[0]);
  expect(b2[1]).toEqual({ type: "text", key: "text:2", text: "hello world", from: 2, to: 3 });

  // Prepending an older page rebuilds from scratch.
  const older = { seq: 0, at: 0, type: "user", text: "older" } as ThreadEvent;
  const b3 = cache.update([older, u1, t1, t2]);
  expect(b3.map((b) => b.key)).toEqual(["user:0", "user:1", "text:2"]);
  expect(b3).toEqual(blocks([older, u1, t1, t2]));

  // Dropping the oldest events rebuilds from what is left.
  expect(cache.update([t1, t2])).toEqual(blocks([t1, t2]));
});

test("A109: every step is a row of its own in the order it started; thought chunks in a row join", () => {
  seq = 0;
  const list = blocks([
    ev({ type: "user", text: "go", at: 100 }),
    ev({ type: "thought", text: "a", at: 200 }),
    ev({ type: "thought", text: "b", at: 300 }),
    ev({ type: "text", text: "mid", at: 400 }),
    ev({ type: "tool", id: "t", title: "T", kind: "edit", status: "failed", at: 500 }),
    ev({ type: "text", text: "answer", at: 900 }),
    ev({ type: "consult", role: "reviewer", ms: 5, at: 950 }),
    ev({ type: "user", text: "chat", at: 1000 }),
    ev({ type: "text", text: "reply", at: 1100 }),
  ]);
  const out = rows(list);
  expect(out.map((r) => r.key)).toEqual(["user:1", "thought:2", "text:4", "tool:5", "text:6", "consult:7", "user:8", "text:9"]);
  expect(out[1]).toEqual({ type: "thought", key: "thought:2", text: "ab", first: 2, last: 3 });
  expect(rows(list, out).every((r, i) => r === out[i])).toBe(true);
});

test("a tool id used again in a later turn is a new call in that turn", () => {
  seq = 0;
  const out = rows(
    blocks([
      ev({ type: "user", text: "one" }),
      ev({ type: "tool", id: "touch", title: "touch a.txt", status: "completed", at: 10 }),
      ev({ type: "user", text: "two", at: 100 }),
      ev({ type: "tool", id: "touch", title: "touch b.txt", status: "completed", at: 110 }),
    ]),
  );
  expect(out.map((r) => (r.type === "tool" ? [r.key, r.tool.title] : r.key))).toEqual(["user:1", ["tool:2", "touch a.txt"], "user:3", ["tool:4", "touch b.txt"]]);
});

test("text written while a tool call runs stays where it was written once the call ends", () => {
  seq = 0;
  const events = [ev({ type: "user", text: "go" }), ev({ type: "tool", id: "t", title: "T", status: "in_progress" }), ev({ type: "text", text: "progress" }), ev({ type: "tool", id: "t", status: "completed" }), ev({ type: "text", text: "done" })];
  expect(rows(blocks(events.slice(0, 3))).map((r) => r.key)).toEqual(["user:1", "tool:2", "text:3"]);
  expect(rows(blocks(events)).map((r) => r.key)).toEqual(["user:1", "tool:2", "text:3", "text:5"]);
});

const whole = (text: string, from: "head" | "tail" = "head") => ({ text, hidden: 0, from });

test("toolView picks a call's view from its kind, input and content", () => {
  expect(toolView({ id: "a", kind: "execute", status: "failed", input: { command: "ls" }, output: "Exit code 255\nnope" })).toEqual({ type: "command", command: whole("ls"), output: whole("nope", "tail"), exit: 255 });
  expect(toolView({ id: "a", kind: "execute", status: "completed", input: { command: "echo" }, output: "Exit code 2\n" })).toEqual({ type: "command", command: whole("echo"), output: whole("Exit code 2", "tail"), exit: null });
  expect(toolView({ id: "a", kind: "execute", status: "failed", input: { command: "x" }, output: "Exit code 1" })).toEqual({ type: "command", command: whole("x"), output: null, exit: 1 });
  expect(toolView({ id: "a", kind: "execute", status: "completed", input: { command: ["git", "add", "a b"] }, output: "ok" })).toMatchObject({ type: "raw" });
  const described: Tool = { id: "a", kind: "execute", input: { command: "make", description: "Build project" }, content: [{ type: "content", content: { type: "text", text: "Build project" } }, { type: "terminal", terminalId: "t" }] };
  expect(toolView({ ...described, status: "completed" })).toEqual({ type: "command", command: whole("make"), output: null, exit: null });
  expect(toolView({ ...described, status: "completed", content: [{ type: "content", content: { type: "text", text: "/project" } }] })).toEqual({ type: "command", command: whole("make"), output: whole("/project", "tail"), exit: null });
  expect(toolView({ ...described, status: "failed", output: { duration: 3 }, content: [{ type: "content", content: { type: "text", text: "Exit code 2\nBuild failed" } }, { type: "content", content: { type: "image", data: "x" } }] })).toEqual({ type: "command", command: whole("make"), output: whole("Build failed", "tail"), exit: 2 });
  expect(toolView({ id: "a", kind: "edit", status: "completed", content: [{ type: "diff", path: "f", newText: "a\r\nb\r\n" }, { type: "diff", path: "g", oldText: "x\n", newText: "" }], output: "done" })).toEqual({ type: "diff", diffs: [{ path: "f", before: [], after: ["a", "b"] }, { path: "g", before: ["x"], after: [] }], output: null });
  const big = "l\n".repeat(1000);
  expect(toolView({ id: "a", kind: "edit", content: [{ type: "diff", path: "h", oldText: big, newText: big + "m" }] })).toEqual({ type: "diff", diffs: [{ path: "h", text: whole("@@ -1000,0 +1001,1 @@\n+ m") }], output: null });
  const created = Array.from({ length: DIFF_LINES + 1 }, (_, i) => `${i}`);
  expect(toolView({ id: "a", kind: "edit", content: [{ type: "diff", path: "Cargo.lock", newText: created.join("\n") }] })).toEqual({ type: "diff", diffs: [{ path: "Cargo.lock", text: { text: [`@@ -0,0 +1,${DIFF_LINES + 1} @@`, ...created.slice(0, CLIP_LINES - 1).map((l) => `+ ${l}`)].join("\n"), hidden: DIFF_LINES + 2 - CLIP_LINES, from: "head" } }], output: null });
  expect(toolView({ id: "a", kind: "edit", content: [{ type: "diff", path: "Cargo.lock", newText: created.slice(1).join("\n") }] })).toEqual({ type: "diff", diffs: [{ path: "Cargo.lock", before: [], after: created.slice(1) }], output: null });
  expect(toolView({ id: "a", kind: "read", status: "completed", input: { file_path: "C:\\A.md" }, output: "1\thi" })).toEqual({ type: "result", path: "C:\\A.md", text: whole("1\thi") });
  expect(toolView({ id: "a", kind: "search", status: "completed", content: [{ type: "content", content: { type: "text", text: "No matches" } }] })).toEqual({ type: "result", path: null, text: whole("No matches") });
  expect(toolView({ id: "a", kind: "read", status: "pending", input: {} })).toEqual({ type: "raw", input: whole("{}"), output: null });
  expect(toolView({ id: "a", kind: "other", input: { q: 1 }, output: { r: 2 } })).toEqual({ type: "raw", input: whole('{\n  "q": 1\n}'), output: whole('{\n  "r": 2\n}') });
});

test("clip keeps a head or a tail within its line and character limits and counts the lines it leaves out", () => {
  const many = Array.from({ length: 2001 }, (_, i) => `${i + 1}`).join("\n");
  expect(clip(many, "head")).toEqual({ text: Array.from({ length: CLIP_LINES }, (_, i) => `${i + 1}`).join("\n"), hidden: 2001 - CLIP_LINES, from: "head" });
  expect(clip(many, "tail")).toEqual({ text: Array.from({ length: CLIP_LINES }, (_, i) => `${2001 - CLIP_LINES + i + 1}`).join("\n"), hidden: 2001 - CLIP_LINES, from: "tail" });
  const long = "x".repeat(CLIP_CHARS + 5);
  expect(clip(`a\n${long}`, "head")).toEqual({ text: `a\n${"x".repeat(CLIP_CHARS - 2)}`, hidden: 1, from: "head" });
  expect(clip(`${long}\nb`, "tail")).toEqual({ text: `${"x".repeat(CLIP_CHARS - 2)}\nb`, hidden: 1, from: "tail" });
  expect(clip("", "head")).toEqual({ text: "", hidden: 0, from: "head" });
  expect(clip(`${"x".repeat(CLIP_CHARS - 1)}\u{1F600}`, "head").text).toBe("x".repeat(CLIP_CHARS - 1));
  expect(clip(`\u{1F600}${"x".repeat(CLIP_CHARS - 1)}`, "tail").text).toBe("x".repeat(CLIP_CHARS - 1));
});

test("a turn's plan follows its last tool call, then its reply, errors, Goal done and changes; the plan takes its latest steps", () => {
  seq = 0;
  const step = (content: string, status: string) => ({ content, priority: "medium", status });
  const list = blocks([
    ev({ type: "user", text: "go", turn: 3 }),
    ev({ type: "plan", steps: [step("a", "in_progress"), step("b", "pending")] }),
    ev({ type: "tool", id: "t", title: "T", kind: "edit" }),
    ev({ type: "plan", steps: [step("a", "completed"), step("b", "completed")] }),
    ev({ type: "text", text: "done" }),
    ev({ type: "error", message: "boom", kind: "agent" }),
    ev({ type: "error", message: "late", kind: "no_progress" }),
    ev({ type: "status", status: "done" }),
    ev({ type: "status", status: "waiting" }),
    ev({ type: "user", text: "chat", turn: 4 }),
    ev({ type: "text", text: "hi" }),
  ]);
  const out = rows(list);
  expect(out.map((r) => r.key)).toEqual(["user:1", "tool:3", "plan:2", "text:5", "error:6", "error:7", "done:8", "changes:3", "user:10", "text:11"]);
  expect(out[2]).toMatchObject({ steps: [step("a", "completed"), step("b", "completed")], first: 2, last: 4 });
  expect(out[4]).toMatchObject({ reason: { key: "flow.error.failed", detail: "boom" } });
  expect(out[5]).toMatchObject({ reason: { key: "flow.stuck.no_progress", detail: null } });
  expect(out[7]).toEqual({ type: "changes", key: "changes:3", turn: 3, settled: true });
  expect(rows(list, out)[7]).toBe(out[7]);
  seq = 0;
  expect(rows(blocks([ev({ type: "user", text: "go" }), ev({ type: "tool", id: "t", title: "T" })])).map((r) => r.key)).toEqual(["user:1", "tool:2"]);
});

test("a running status with a turn other than its user message's opens that turn; a turn's changes settle once a later turn shows agent output", () => {
  seq = 0;
  const head = [
    ev({ type: "user", text: "go", turn: 7 }),
    ev({ type: "status", status: "running", turn: 7 }),
    ev({ type: "plan", steps: [{ content: "a", priority: "medium", status: "pending" }] }),
    ev({ type: "tool", id: "t", title: "T", kind: "edit", status: "completed" }),
    ev({ type: "error", message: "x", kind: "agent" }),
    ev({ type: "status", status: "running", turn: 8 }),
    ev({ type: "consult", role: "reviewer", ms: 5 }),
  ];
  const early = rows(blocks(head));
  expect(early.map((r) => r.key)).toEqual(["user:1", "tool:4", "plan:3", "error:5", "changes:7", "retry:6", "consult:7"]);
  expect(early[4]).toMatchObject({ turn: 7, settled: false });
  const out = rows(blocks([...head, ev({ type: "plan", steps: [] }), ev({ type: "tool", id: "t", title: "T", kind: "edit" })]), early);
  expect(out.map((r) => r.key)).toEqual(["user:1", "tool:4", "plan:3", "error:5", "changes:7", "retry:6", "consult:7", "tool:9", "plan:8", "changes:8"]);
  expect(out[4]).toMatchObject({ turn: 7, settled: true });
  expect(out[9]).toMatchObject({ turn: 8, settled: false });
  seq = 0;
  const resumed = rows(blocks([
    ev({ type: "user", text: "go", turn: 7 }),
    ev({ type: "status", status: "waiting" }),
    ev({ type: "status", status: "running", turn: 8 }),
    ev({ type: "tool", id: "t", title: "T", kind: "edit" }),
    ev({ type: "status", status: "waiting" }),
  ]));
  expect(resumed.map((r) => r.key)).toEqual(["user:1", "retry:3", "tool:4", "changes:8"]);
  expect(resumed[3]).toMatchObject({ turn: 8 });
  seq = 0;
  const page = rows(blocks([ev({ type: "status", status: "running", turn: 5 }), ev({ type: "tool", id: "t", title: "T", kind: "edit", at: 9 })]));
  expect(page.map((r) => r.key)).toEqual(["retry:1", "tool:2", "changes:5"]);
  const whole = rows(blocks([{ seq: 0, at: 0, type: "user", text: "go", turn: 5 } as ThreadEvent, { seq: 1, at: 0, type: "status", status: "running", turn: 5 } as ThreadEvent, { seq: 2, at: 9, type: "tool", id: "t", title: "T", kind: "edit" } as ThreadEvent]), page);
  expect(whole.map((r) => r.key)).toEqual(["user:0", "tool:2", "changes:5"]);
  expect(whole[2]).toBe(page[2]);
  seq = 0;
  expect(blocks([ev({ type: "user", text: "old" }), ev({ type: "status", status: "running" })]).map((b) => b.key)).toEqual(["user:1"]);
});

test("T165 terminal output chunks join as text, the exit code shows on success, and a row tells a command's time and an edit's line counts", () => {
  seq = 0;
  const at = (ms: number, event: Record<string, unknown>) => ({ seq: ++seq, at: ms, ...event }) as ThreadEvent;
  const [block] = blocks([
    at(1000, { type: "tool", id: "c", title: "ls", kind: "execute", status: "in_progress", input: { command: "ls" }, content: [{ type: "terminal", terminalId: "c" }] }),
    at(1200, { type: "tool", id: "c", terminal: "a\n" }),
    at(1500, { type: "tool", id: "c", terminal: "b\n" }),
    at(3400, { type: "tool", id: "c", status: "completed", exit: 0 }),
  ]) as Extract<ReturnType<typeof blocks>[number], { type: "tool" }>[];
  expect(toolView(block.tool)).toEqual({ type: "command", command: whole("ls"), output: whole("a\nb", "tail"), exit: 0 });
  expect(toolFacts(block)).toEqual({ type: "command", exit: 0, ms: 2400 });
  const codex: Tool = { id: "x", kind: "execute", status: "completed", input: { command: "true" }, output: { exit_code: 0 } };
  expect(toolView(codex)).toEqual({ type: "command", command: whole("true"), output: null, exit: 0 });
  expect(toolView({ ...codex, kind: "other" })).toEqual({ type: "raw", input: whole('{\n  "command": "true"\n}'), output: null });
  expect(toolView({ ...codex, output: undefined, exit: 2, status: "failed", terminal: "Exit code 2\nboom" })).toMatchObject({ output: whole("Exit code 2\nboom", "tail"), exit: 2 });
  expect(toolFacts({ tool: { ...codex, status: "in_progress" }, start: 0, end: 5 })).toBe(null);
  expect(toolFacts({ tool: { id: "e", kind: "execute", status: "completed", input: { command: "make" } }, start: 0, end: 900 })).toEqual({ type: "command", exit: null, ms: 900 });
  const edit: Tool = { id: "d", kind: "edit", content: [{ type: "diff", path: "f", oldText: "a\nb\nc\n", newText: "a\nB\nc\nd\n" }, { type: "diff", path: "g", newText: "x\n" }] };
  expect(toolFacts({ tool: edit, start: 0, end: 0 })).toEqual({ type: "diff", added: 3, removed: 1 });
  const big = "l\n".repeat(1000);
  expect(toolFacts({ tool: { id: "h", kind: "edit", content: [{ type: "diff", path: "h", oldText: big, newText: big + "m" }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 1, removed: 0 });
  const wide = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
  const ends = ["first", ...wide.slice(1, -1), "last"].join("\n");
  expect(toolFacts({ tool: { id: "w", kind: "edit", content: [{ type: "diff", path: "w", oldText: wide.join("\n"), newText: ends }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 3000, removed: 3000 });
  for (const [n, marked] of [[999, 1], [1000, 2]]) {
    const file = Array.from({ length: n }, (_, i) => `line ${i}`);
    const swapped = [file[1], file[0], ...file.slice(2)].join("\n");
    expect(toolFacts({ tool: { id: "s", kind: "edit", content: [{ type: "diff", path: "s", oldText: file.join("\n"), newText: swapped }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: marked, removed: marked });
  }
  const far = Array.from({ length: 200_000 }, (_, i) => `line ${i}`);
  const farEdit = ["x", ...far.slice(1, -1), "y"].join("\n");
  expect(toolFacts({ tool: { id: "f", kind: "edit", content: [{ type: "diff", path: "f", oldText: far.join("\n"), newText: farEdit }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 200_000, removed: 200_000 });
  const rewrite = (k: string) => Array.from({ length: 2000 }, (_, i) => `${k}${i}`).join("\n");
  const counted: Tool = { id: "r", kind: "edit", content: [{ type: "diff", path: "a", oldText: "a", newText: "b" }, { type: "diff", path: "r", oldText: rewrite("old"), newText: rewrite("new") }] };
  expect(toolFacts({ tool: counted, start: 0, end: 0 })).toEqual({ type: "diff", added: 2001, removed: 2001 });
  const shared = ["}", "", ...Array.from({ length: 3000 }, (_, i) => `${i}`)];
  const kept = [...shared.slice(0, 2), "x", ...shared.slice(2).reverse()];
  expect(toolFacts({ tool: { id: "t", kind: "edit", content: [{ type: "diff", path: "t", oldText: ["a", ...shared].join("\n"), newText: ["b", ...kept].join("\n") }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 3004, removed: 3003 });
  const edit1 = (oldText: string, newText: string) => toolFacts({ tool: { id: "q", kind: "edit", content: [{ type: "diff", path: "q", oldText, newText }] }, start: 0, end: 0 });
  const grown = ["b", ...Array(1500).fill("a"), "b"].join("\n");
  expect(edit1("a", grown)).toEqual({ type: "diff", added: 1501, removed: 0 });
  expect(edit1(grown, "a")).toEqual({ type: "diff", added: 0, removed: 1501 });
  const long = ["b", ...Array(2600).fill("a"), "b"].join("\n");
  expect(edit1(Array(1000).fill("a").join("\n"), long)).toEqual({ type: "diff", added: 2602, removed: 1000 });
  const unique = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);
  expect(edit1(unique(710).join("\n"), unique(710).reverse().join("\n"))).toEqual({ type: "diff", added: 709, removed: 709 });
  const turned = { type: "diff", path: "v", oldText: unique(800).join("\n"), newText: unique(800).reverse().join("\n") };
  expect(toolFacts({ tool: { id: "v", kind: "edit", content: [turned] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 799, removed: 799 });
  expect(toolFacts({ tool: { id: "v", kind: "edit", content: [turned, turned] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 1600, removed: 1600 });
  const both = toolView({ id: "v", kind: "edit", content: [turned, turned] });
  expect(both.type === "diff" && both.diffs.map((d) => ("text" in d ? d.text.text.split("\n")[0] : "sides"))).toEqual(["@@ -1,800 +1,800 @@", "@@ -1,800 +1,800 @@"]);
  const one = toolView({ id: "v", kind: "edit", content: [turned] });
  expect(one.type === "diff" && "before" in one.diffs[0]).toBe(true);
  const braces = (k: string) => Array.from({ length: 2000 }, (_, i) => (i % 10 === 0 ? "}" : `${k}${i}`)).join("\n");
  expect(toolFacts({ tool: { id: "u", kind: "edit", content: [{ type: "diff", path: "u", oldText: braces("old"), newText: braces("new") }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 1999, removed: 1999 });
  const added = Array.from({ length: 1500 }, (_, i) => `new ${i}`).join("\n");
  expect(toolFacts({ tool: { id: "n", kind: "edit", content: [{ type: "diff", path: "n", oldText: "", newText: added }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 1500, removed: 0 });
  expect(toolFacts({ tool: { id: "n", kind: "edit", content: [{ type: "diff", path: "n", oldText: added, newText: "" }] }, start: 0, end: 0 })).toEqual({ type: "diff", added: 0, removed: 1500 });
  const killed: Tool = { id: "k", kind: "execute", status: "failed", input: { command: "sh x" }, terminal: "Exit code 0\n", exit: 3 };
  expect(toolView(killed)).toEqual({ type: "command", command: whole("sh x"), output: whole("Exit code 0", "tail"), exit: 3 });
  expect(toolView({ ...killed, exit: undefined })).toEqual({ type: "command", command: whole("sh x"), output: whole("Exit code 0", "tail"), exit: null });
  const echoed: Tool = { id: "o", kind: "execute", status: "completed", input: { command: "echo Exit code 0" }, terminal: "Exit code 0\n", exit: 0 };
  expect(toolView(echoed)).toEqual({ type: "command", command: whole("echo Exit code 0"), output: whole("Exit code 0", "tail"), exit: 0 });
  const argv: Tool = { id: "v", kind: "execute", status: "completed", input: { command: ["ls"] }, content: [{ type: "terminal", terminalId: "v" }], output: { exit_code: 0 } };
  expect(toolView(argv)).toEqual({ type: "raw", input: whole('{\n  "command": [\n    "ls"\n  ]\n}'), output: null });
  expect(toolFacts({ tool: { id: "f", kind: "execute", status: "failed", input: { command: ["false"] }, content: [{ type: "content", content: { type: "text", text: "Exit code 2\nboom" } }] }, start: 0, end: 0 })).toEqual({ type: "command", exit: 2, ms: 0 });
});

test("a call the agent asks permission for before it reports it has its row from the request on, and an update in a later turn goes into the call's own row, output included", () => {
  seq = 0;
  const list = blocks([
    ev({ type: "user", text: "go", turn: 1 }),
    ev({ type: "permission", id: "p", tool: { id: "g", title: "Run ls", kind: "execute", status: "pending" }, options: [] }),
    ev({ type: "permission", id: "p", outcome: "rejected" }),
    ev({ type: "tool", id: "g", status: "completed" }),
    ev({ type: "user", text: "next", turn: 2 }),
    ev({ type: "tool", id: "g", output: "late" }),
    ev({ type: "tool", id: "none", output: "never named" }),
  ]);
  expect(list.map((b) => b.key)).toEqual(["user:1", "tool:2", "user:5"]);
  expect(list[1]).toMatchObject({ tool: { id: "g", title: "Run ls", status: "completed", output: "late" }, first: 2, last: 6 });
});

test("a call and the request for permission it needs make one row, whichever comes first; a request after its call's row was dropped shows by itself until the page with the call is back", () => {
  const user = { seq: 1, at: 1, type: "user", text: "go", turn: 1 } as ThreadEvent;
  const call = (seq: number) => ({ seq, at: seq, type: "tool", id: "g", title: "Run ls", kind: "execute", status: "pending" }) as ThreadEvent;
  const request = (seq: number) => ({ seq, at: seq, type: "permission", id: "p", tool: { id: "g", title: "Allow ls?", kind: "execute" }, options: [] }) as ThreadEvent;
  const done = { seq: 4, at: 4, type: "tool", id: "g", status: "completed" } as ThreadEvent;
  for (const [name, events] of [["request first", [user, request(2), call(3), done]], ["call first", [user, call(2), request(3), done]]] as const) {
    const calls = rows(blocks(events)).filter((r) => r.type === "tool");
    expect([name, calls.map((r) => [r.key, r.tool.title, r.tool.status])]).toEqual([name, [["tool:2", "Run ls", "completed"]]]);
  }
  const text = { seq: 3, at: 3, type: "text", text: "a" } as ThreadEvent;
  const all = [user, call(2), text, request(4)];
  const cache = new BlockCache();
  const head = headAfter(NO_HEAD, all.slice(0, 2));
  cache.update([text], head);
  expect(cache.update([text, request(4)], head).map((b) => b.key)).toEqual(["text:3", "tool:4"]);
  expect(cache.update(all).map((b) => b.key)).toEqual(["user:1", "tool:2", "text:3"]);
});

test("a named event of a call that has not ended goes into its row, whatever turn it comes in, and the turn that brings it still shows its changes; one of a call that has ended starts a new one", () => {
  for (const [status, keys] of [
    ["in_progress", ["user:1", "tool:2", "changes:1", "user:4", "text:6", "changes:2"]],
    [undefined, ["user:1", "tool:2", "changes:1", "user:4", "text:6", "changes:2"]],
    ["completed", ["user:1", "tool:2", "changes:1", "user:4", "tool:5", "text:6", "changes:2"]],
    ["failed", ["user:1", "tool:2", "changes:1", "user:4", "tool:5", "text:6", "changes:2"]],
  ] as const) {
    seq = 0;
    const list = blocks([
      ev({ type: "user", text: "go", turn: 1 }),
      ev({ type: "tool", id: "g", title: "Run", kind: "execute", status }),
      ev({ type: "status", status: "waiting" }),
      ev({ type: "user", text: "next", turn: 2 }),
      ev({ type: "tool", id: "g", title: "Run it", status: "completed", output: "out" }),
      ev({ type: "text", text: "done" }),
    ]);
    expect([status, rows(list).map((r) => r.key)]).toEqual([status, keys]);
    const last = list.findLast((b) => b.type === "tool");
    expect(last).toMatchObject({ tool: { id: "g", title: "Run it", status: "completed", output: "out" }, last: 5 });
  }
});

test("a message that joined the running turn begins none: it offers no rewind, the turn keeps its calls and has one changes card, also when its start was dropped", () => {
  const thread = [
    { type: "user", text: "go", turn: 3 },
    { type: "tool", id: "a", title: "Edit", kind: "edit", status: "in_progress" },
    { type: "user", text: "use tabs", turn: 3, joined: true },
    { type: "tool", id: "a", status: "completed" },
    { type: "text", text: "Done." },
    { type: "status", status: "waiting" },
    { type: "user", text: "next", turn: 4 },
  ].map((e, i) => ({ seq: i + 1, at: 0, ...e }) as ThreadEvent);
  const of = (from: number) => {
    const head = headAfter(NO_HEAD, thread.slice(0, from));
    return rows(blocks(thread.slice(from), head), [], head).map((r) => (r.type === "user" ? `${r.text} ${r.joined ? "joined" : r.turn}` : r.key));
  };
  expect(of(0)).toEqual(["go 3", "tool:2", "use tabs joined", "text:5", "changes:3", "next 4"]);
  expect(of(4)).toEqual(["text:5", "changes:3", "next 4"]);
  // A page that begins inside the turn knows its number from the message, and takes it for no start.
  const page = blocks(thread.slice(2));
  expect(rows(page).map((r) => r.key)).toEqual(["user:3", "text:5", "changes:3", "user:7"].filter((k) => k !== "changes:3"));
  expect(page.filter(isOpener).map((b) => b.key)).toEqual(["user:7"]);
});

test("an agent's form shows once it ended: the labels picked and words written by question, none for one passed over, and nothing while it waits", () => {
  const questions = [
    { id: "db", kind: "single", header: "Database", text: "Which one?", options: [{ value: "pg", label: "Postgres" }] },
    { id: "why", kind: "text", text: "Why?" },
    { id: "key", kind: "text", text: "Key?", secret: true },
  ];
  const ask = { seq: 1, at: 0, type: "permission", id: "f", options: [{ id: "decline", name: "Skip", kind: "reject_once" }], tool: { id: "", title: "Which one?", kind: "other" }, questions } as unknown as ThreadEvent;
  const end = (more: object) => ({ seq: 2, at: 0, type: "permission", id: "f", ...more }) as unknown as ThreadEvent;
  const shown = (events: ThreadEvent[]) => rows(blocks(events)).map((r) => (r.type === "asked" ? [r.key, r.ended, answered(r)] : r));
  expect(shown([ask])).toEqual([]);
  const said = { outcome: { chosen: "accept" }, answers: [{ id: "db", picked: ["pg"], text: "16" }, { id: "why", text: "known" }] };
  expect(shown([ask, end(said)])).toEqual([["asked:1", "answered", "Database: Postgres, 16\nWhy?: known"]]);
  expect(shown([end(said)])).toEqual([["asked:2", "answered", "pg, 16\nknown"]]);
  expect(shown([ask, end({ outcome: { chosen: "decline" } })])).toEqual([["asked:1", "skipped", ""]]);
  expect(shown([ask, end({ outcome: "cancelled" })])).toEqual([["asked:1", "skipped", ""]]);
});

test("an ended form keeps each question in full on a line of its own, with its answer or, skipped, stopped or left out, without; the short name stands in only for a question without words", () => {
  const questions = [
    { id: "db", kind: "single", header: "Database", text: "Which one?", options: [{ value: "pg", label: "Postgres" }] },
    { id: "why", kind: "text", header: "Why", text: "Say why,\n in short" },
    { id: "bare", kind: "text", header: "Note", text: " " },
    { id: "zh", kind: "text", text: "叫什么？" },
  ];
  const kept = (more: object, asked = true) => {
    const events = [{ seq: 1, at: 0, type: "permission", id: "f", options: [], questions }, { seq: 2, at: 0, type: "permission", id: "f", ...more }] as unknown as ThreadEvent[];
    return rows(blocks(asked ? events : events.slice(1))).map((r) => (r.type === "asked" ? [r.ended, recap(r).split("\n")] : r));
  };
  const all = { outcome: { chosen: "accept" }, answers: [{ id: "db", picked: ["pg"], text: "16" }, { id: "why", text: "known" }, { id: "bare", text: "none" }, { id: "zh", text: "艾达" }] };
  expect(kept(all)).toEqual([["answered", ["Which one? Postgres, 16", "Say why, in short: known", "Note: none", "叫什么？ 艾达"]]]);
  expect(kept({ outcome: { chosen: "accept" }, answers: [{ id: "why", text: "known" }] })).toEqual([["answered", ["Which one?", "Say why, in short: known", "Note", "叫什么？"]]]);
  for (const outcome of [{ chosen: "decline" }, "cancelled"]) expect(kept({ outcome })).toEqual([["skipped", ["Which one?", "Say why, in short", "Note", "叫什么？"]]]);
  expect(kept(all, false)).toEqual([["answered", ["pg, 16", "known", "none", "艾达"]]]);
});

test("a quote goes under what the draft holds, each line marked, with room to write below", () => {
  expect(quoted("", "one\n\ntwo\n")).toBe("> one\n>\n> two\n\n");
  expect(quoted("mine \n", "x")).toBe("mine\n\n> x\n\n");
});
