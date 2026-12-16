import { expect, test } from "nsh/test";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";
import { BlockCache, blocks, clip, CLIP_CHARS, CLIP_LINES, contentText, duration, rows, stuckReason, toolGlyph, toolTitle, toolView, workCounts } from "./model";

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
  expect(out[0]).toEqual({ type: "tool", key: "tool:1", tool: { id: "t", title: "Read a", kind: "read", status: "completed", input: { path: "a" }, output: "body" }, first: 1, last: 3, end: 0 });
  expect(out[1]).toEqual({ type: "consult", key: "consult:2", role: "reviewer", ms: 1200, first: 2, last: 2, end: 0 });
});

test("the stuck reason is the last error: its own copy for known kinds, the raw message otherwise", () => {
  seq = 0;
  expect(stuckReason([ev({ type: "error", message: "x", kind: "store" }), ev({ type: "error", message: "late", kind: "no_progress" })])).toEqual({ key: "flow.stuck.no_progress", detail: null });
  expect(stuckReason([ev({ type: "error", message: "Authentication required", kind: "needs_login" })])).toEqual({
    key: "flow.stuck.needs_login",
    detail: "Authentication required",
  });
  expect(stuckReason([ev({ type: "error", message: "boom" })])).toEqual({ key: "flow.stuck.failed", detail: "boom" });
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

test("BlockCache keeps earlier block references on streaming append and rebuilds cleanly on prepend or replacement", () => {
  seq = 0;
  const cache = new BlockCache();
  const u1 = ev({ type: "user", text: "first" });
  const t1 = ev({ type: "text", text: "hello" });
  const t2 = ev({ type: "text", text: " world" });
  const b1 = cache.update([u1, t1]);
  const b2 = cache.update([u1, t1, t2]);
  expect(b2[0]).toBe(b1[0]);
  expect(b2[1]).toEqual({ type: "text", key: "text:2", text: "hello world", from: 2, to: 3, end: 0 });

  // Prepending an older page rebuilds from scratch.
  const older = { seq: 0, at: 0, type: "user", text: "older" } as ThreadEvent;
  const b3 = cache.update([older, u1, t1, t2]);
  expect(b3.map((b) => b.key)).toEqual(["user:0", "user:1", "text:2"]);
  expect(b3).toEqual(blocks([older, u1, t1, t2]));

  // Replacing an interior event rebuilds instead of returning stale blocks.
  const alt = { ...u1, text: "changed" } as ThreadEvent;
  const b4 = cache.update([older, alt, t1, t2]);
  expect(b4[1]).toEqual({ type: "user", key: "user:1", text: "changed", at: 0 });
});

test("thought chunks in a row join; each turn's work runs from its user message to its last tool call, thought or consult", () => {
  seq = 0;
  const list = blocks([
    ev({ type: "user", text: "go", at: 100 }),
    ev({ type: "thought", text: "a", at: 200 }),
    ev({ type: "thought", text: "b", at: 300 }),
    ev({ type: "text", text: "mid", at: 400 }),
    ev({ type: "tool", id: "t", kind: "edit", status: "failed", at: 500 }),
    ev({ type: "text", text: "answer", at: 900 }),
    ev({ type: "user", text: "chat", at: 1000 }),
    ev({ type: "text", text: "reply", at: 1100 }),
  ]);
  const out = rows(list);
  expect(out.map((r) => r.key)).toEqual(["user:1", "work:thought:2", "text:6", "user:7", "text:8"]);
  const work = out[1];
  if (work.type !== "work") throw new Error("not work");
  expect(work.items.map((b) => b.key)).toEqual(["thought:2", "text:4", "tool:5"]);
  expect(work.items[0]).toEqual({ type: "thought", key: "thought:2", text: "ab", first: 2, last: 3, end: 300 });
  expect([work.first, work.last, work.start, work.end, work.answered]).toEqual([2, 5, 100, 500, true]);
  expect(workCounts(work.items)).toEqual([
    { key: "flow.work.edit", n: 1 },
    { key: "flow.work.thought", n: 1 },
    { key: "flow.work.failed", n: 1 },
  ]);
  expect(rows(list, out)[1]).toBe(work);
});

test("work with no reply after it is unanswered; a page without its user message has no start time", () => {
  seq = 0;
  const out = rows(blocks([ev({ type: "tool", id: "a", at: 50 }), ev({ type: "consult", role: "r", ms: 1, at: 70 })]));
  expect(out.length).toBe(1);
  expect(out[0]).toMatchObject({ type: "work", key: "work:tool:1", first: 1, last: 2, start: null, end: 70, answered: false });
  expect(workCounts((out[0] as Extract<(typeof out)[number], { type: "work" }>).items)).toEqual([{ key: "flow.work.other", n: 1 }]);
});

test("a tool id used again in a later turn is a new call in that turn's work", () => {
  seq = 0;
  const out = rows(
    blocks([
      ev({ type: "user", text: "one" }),
      ev({ type: "tool", id: "touch", title: "touch a.txt", status: "completed", at: 10 }),
      ev({ type: "user", text: "two", at: 100 }),
      ev({ type: "tool", id: "touch", title: "touch b.txt", status: "completed", at: 110 }),
    ]),
  );
  expect(out.map((r) => r.key)).toEqual(["user:1", "work:tool:2", "user:3", "work:tool:4"]);
  expect(out.map((r) => (r.type === "work" ? [r.items.map((b) => (b.type === "tool" ? b.tool.title : "")), r.start, r.end] : null))).toEqual([null, [["touch a.txt"], 0, 10], null, [["touch b.txt"], 100, 110]]);
});

test("a turn is unanswered when an error ends it or its reply is blank", () => {
  seq = 0;
  const failed = rows(blocks([ev({ type: "user", text: "go" }), ev({ type: "tool", id: "t" }), ev({ type: "text", text: "partial" }), ev({ type: "error", message: "x" }), ev({ type: "status", status: "stuck" })]));
  expect(failed.map((r) => r.key)).toEqual(["user:1", "work:tool:2", "text:3"]);
  expect(failed[1]).toMatchObject({ answered: false });
  seq = 0;
  const blank = rows(blocks([ev({ type: "user", text: "go" }), ev({ type: "tool", id: "t" }), ev({ type: "text", text: " \n " })]));
  expect(blank[1]).toMatchObject({ answered: false });
});

test("text written while a tool call runs stays in the work; only the text after the call's last update is the reply", () => {
  seq = 0;
  const events = [
    ev({ type: "user", text: "go" }),
    ev({ type: "tool", id: "t", status: "in_progress" }),
    ev({ type: "text", text: "progress" }),
    ev({ type: "tool", id: "t", status: "completed" }),
  ];
  const open = rows(blocks(events));
  expect(open.map((r) => r.key)).toEqual(["user:1", "work:tool:2"]);
  expect(open[1]).toMatchObject({ answered: false });
  const answered = rows(blocks([...events, ev({ type: "text", text: "done" })]));
  expect(answered.map((r) => r.key)).toEqual(["user:1", "work:tool:2", "text:5"]);
  expect(answered[1]).toMatchObject({ answered: true });
  expect((answered[1] as Extract<(typeof answered)[number], { type: "work" }>).items.map((b) => b.key)).toEqual(["tool:2", "text:3"]);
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
  expect(toolView({ id: "a", kind: "edit", content: [{ type: "diff", path: "h", oldText: big, newText: big + "m" }] })).toEqual({ type: "diff", diffs: [{ path: "h", text: { text: Array(CLIP_LINES).fill("- l").join("\n"), hidden: 2001 - CLIP_LINES, from: "head" } }], output: null });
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
