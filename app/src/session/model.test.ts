import { expect, test } from "nsh/test";
import type { Session } from "../protocol/Session";
import type { MachineSessions } from "../tree/model";
import { classifyCreateError, createErrorKey, createRequest, dirsErrorKey, folderLabel, folderLabels, folderName, onlineMachines, pickMachine, usedDirectories } from "./model";

const mkSession = (id: string, dir: string, active: number): Session => ({
  id,
  dir,
  agent: "claude",
  title: id,
  status: "waiting",
  goal: false,
  created: active,
  active,
  rev: 1,
});

const MACHINES: MachineSessions[] = [
  { machine: { id: "m1", name: "Mac", online: false }, sessions: [mkSession("s1", "/work/a", 100)] },
  {
    machine: { id: "m2", name: "Win", online: true },
    sessions: [
      mkSession("s2", "/work/old", 10),
      mkSession("s3", "/work/new", 50),
      mkSession("s4", "/work/new", 20),
      mkSession("s6", "/work/new ", 40),
    ],
  },
  { machine: { id: "m3", name: "Linux", online: true }, sessions: [mkSession("s5", "/home/dev", 30)] },
];

test("onlineMachines and pickMachine skip offline machines and fall back to the first online machine", () => {
  expect(onlineMachines(MACHINES).map((m) => m.id)).toEqual(["m2", "m3"]);
  expect(pickMachine(MACHINES, null)?.id).toBe("m2");
  expect(pickMachine(MACHINES, "m3")?.id).toBe("m3");
  expect(pickMachine(MACHINES, "m1")?.id).toBe("m2");
  expect(pickMachine([MACHINES[0]], null)).toBeNull();
});

test("usedDirectories deduplicates exact per-machine directories without trimming valid trailing spaces", () => {
  expect(usedDirectories(MACHINES, "m2")).toEqual(["/work/new", "/work/new ", "/work/old"]);
  expect(usedDirectories(MACHINES, "m3")).toEqual(["/home/dev"]);
  expect(usedDirectories(MACHINES, null)).toEqual([]);
  expect(usedDirectories(MACHINES, "missing")).toEqual([]);
});

test("createErrorKey maps known create errors and falls back to generic failure copy", () => {
  expect(createErrorKey("not_dir")).toBe("new.error.not_dir");
  expect(createErrorKey("dir_busy")).toBe("new.error.dir_busy");
  expect(createErrorKey("agent_disabled")).toBe("new.error.agent_disabled");
  expect(createErrorKey("model_disabled")).toBe("new.error.model_disabled");
  expect(createErrorKey("unusable")).toBe("new.error.unusable");
  expect(createErrorKey("workflow_not_found")).toBe("new.error.workflow_not_found");
  expect(createErrorKey("io")).toBe("new.error.failed");
  expect(createErrorKey(null)).toBe("new.error.failed");

  expect(classifyCreateError("not_dir", "missing")).toEqual({ key: "new.error.not_dir" });
  expect(classifyCreateError("dir_busy", "busy")).toEqual({ key: "new.error.dir_busy" });
  expect(classifyCreateError("needs_login", "  Authentication required  ")).toEqual({ raw: "Authentication required" });
  expect(classifyCreateError("needs_login", "   ")).toEqual({ key: "new.error.failed" });
  expect(classifyCreateError("workflow_not_found", "missing")).toEqual({ key: "new.error.workflow_not_found" });
});

test("createRequest builds single-agent or Swarm payloads, Swarm also carrying the chosen main agent, and preserves both directory and message whitespace", () => {
  const code = "  fn main() {}\n";
  expect(createRequest({ dir: "/repo/trailing ", text: code, goal: true, swarm: false, agent: "claude", model: "opus", workflow: "ely" })).toEqual({
    dir: "/repo/trailing ",
    agent: "claude",
    model: "opus",
    text: code,
    goal: true,
  });
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: true, agent: "claude", model: "opus", level: "high", workflow: "ely" })).toEqual({
    dir: "/repo",
    agent: "claude",
    model: "opus",
    level: "high",
    workflow: "ely",
    text: code,
    goal: false,
  });
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: true, agent: null, model: null, workflow: "ely" })).toBeNull();
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: true, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: false, agent: "claude", model: "opus", level: "high", workflow: null })).toEqual({
    dir: "/repo",
    agent: "claude",
    model: "opus",
    level: "high",
    text: code,
    goal: false,
  });
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: false, agent: "claude", model: "opus", level: null, workflow: null })).toEqual({
    dir: "/repo",
    agent: "claude",
    model: "opus",
    text: code,
    goal: false,
  });
  expect(createRequest({ dir: "   ", text: code, goal: false, swarm: false, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: "   ", goal: false, swarm: false, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: true, agent: "claude", model: null, workflow: null })).toBeNull();
  expect(createRequest({ dir: "/repo", text: code, goal: false, swarm: false, agent: null, model: null, workflow: "ely" })).toBeNull();
});

test("folderName takes the last part of a Windows or Unix path, keeps a backslash inside a Unix name, and keeps drive roots and /", () => {
  expect(folderName("/work/pay")).toBe("pay");
  expect(folderName("/work/pay/")).toBe("pay");
  expect(folderName("/work/new ")).toBe("new ");
  expect(folderName("C:\\Users\\dev")).toBe("dev");
  expect(folderName("C:\\Users\\dev\\")).toBe("dev");
  expect(folderName("C:\\")).toBe("C:");
  expect(folderName("/")).toBe("/");
  expect(folderName("/home/dev/a\\b")).toBe("a\\b");
  expect(folderName("/home/dev/a\\")).toBe("a\\");
  expect(folderName("C:\\Users/dev")).toBe("dev");
});

test("folderLabel adds the parent folder only when another folder has the same name", () => {
  const among = ["/work/a/app", "/home/b/app", "/work/pay", "C:\\x\\app"];
  expect(folderLabel("/work/pay", among)).toBe("pay");
  expect(folderLabel("/work/a/app", among)).toBe("a/app");
  expect(folderLabel("C:\\x\\app", among)).toBe("x/app");
  expect(folderLabel("/app", ["/app", "/x/app"])).toBe("/app");
  expect(folderLabel("/work/pay", ["/work/pay", "/work/pay"])).toBe("pay");
  expect(folderLabel("/x\\y/app", ["/x\\y/app", "/z/app"])).toBe("x\\y/app");
});

test("dirsErrorKey names missing, unreadable and oversized folders and falls back to generic copy", () => {
  expect(dirsErrorKey("not_dir")).toBe("new.dir.error.not_dir");
  expect(dirsErrorKey("io")).toBe("new.dir.error.io");
  expect(dirsErrorKey("too_large")).toBe("new.dir.error.too_large");
  expect(dirsErrorKey("bad_request")).toBe("new.dir.error.failed");
  expect(dirsErrorKey(null)).toBe("new.dir.error.failed");
});

test("createRequest sends a permission mode other than auto, for one agent and for Swarm", () => {
  const base = { dir: "/r", text: "go", goal: false, agent: "claude", model: null, workflow: "ely" };
  expect(createRequest({ ...base, swarm: false, permission: "ask" })?.permission).toBe("ask");
  expect(createRequest({ ...base, swarm: true, permission: "plan" })?.permission).toBe("plan");
  expect(createRequest({ ...base, swarm: false, permission: "auto" })?.permission).toBe(undefined);
});

test("T207: naming many folders reads the list of folders once", () => {
  let reads = 0;
  const among = Array.from({ length: 100 }, (_, i) => `/p${i}/${i % 2 ? "app" : `f${i}`}`);
  const label = folderLabels({ *[Symbol.iterator]() { for (const path of among) (reads++, yield path); } });
  expect([label(among[0]), label(among[1]), reads]).toEqual(["f0", "p1/app", 100]);
  for (const path of among) label(path);
  expect(reads).toBe(100);
});
