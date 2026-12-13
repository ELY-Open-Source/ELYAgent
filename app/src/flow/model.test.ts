import { expect, test } from "nsh/test";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { BlockCache, blocks, contentText, duration, stuckReason, toolGlyph, toolTitle } from "./model";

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
    ["tool", "tool:t", ""],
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
  expect(out[0]).toEqual({ type: "tool", key: "tool:t", tool: { id: "t", title: "Read a", kind: "read", status: "completed", input: { path: "a" }, output: "body" } });
  expect(out[1]).toEqual({ type: "consult", key: "consult:2", role: "reviewer", ms: 1200 });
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
  expect(b2[1]).toEqual({ type: "text", key: "text:2", text: "hello world", from: 2, to: 3 });

  // Prepending an older page rebuilds from scratch.
  const older = { seq: 0, at: 0, type: "user", text: "older" } as ThreadEvent;
  const b3 = cache.update([older, u1, t1, t2]);
  expect(b3.map((b) => b.key)).toEqual(["user:0", "user:1", "text:2"]);
  expect(b3).toEqual(blocks([older, u1, t1, t2]));

  // Replacing an interior event rebuilds instead of returning stale blocks.
  const alt = { ...u1, text: "changed" } as ThreadEvent;
  const b4 = cache.update([older, alt, t1, t2]);
  expect(b4[1]).toEqual({ type: "user", key: "user:1", text: "changed" });
});
