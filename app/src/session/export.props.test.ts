import { platform } from "nsh";
import { ExportFile } from "ely/app";
import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally } from "../tally";
import { stoppable } from "../net/wholeThread";
import { createExport, fileName, Transcript } from "./export";

const LINES = ["```", "```js", "   ```", "````", "~~~", "~~~~ x", "    ```", "```a`b", "<!-- note", "-->", "<pre>", "</pre>", "- item", "- ```", "  ```", "\t```", "\tcode", "-\t```", "- - ```", "\t\t```", "1.", "-", "> ```", "", "plain", "| a | b |", "\\"];

test("T226 property: every message and reply is in the file once and whole, in order, whatever pages it is read in; one that leaves a fence or HTML open is followed by the line that closes it; each call is one line with its last status, and thoughts, outputs and permissions are left out", async () => {
  const count = tally("a fence or HTML left open", "a call that ended later", "a call that ended in a later turn", "a reply in chunks", "a plan", "a form answered", "a form skipped", "files");
  await forAll(400, async (rng, log) => {
    const events: ThreadEvent[] = [];
    const want: string[] = [];
    let [turn, heads, under] = [0, 0, ""];
    const put = (e: object) => void events.push({ seq: events.length + 1, at: 0, ...e } as ThreadEvent);
    const body = (token: string) => [token, ...Array.from({ length: rng.int(0, 4) }, () => rng.pick(LINES))].join("\n");
    const head = (who: string) => {
      if (who === "user" || under !== who) heads++;
      under = who;
    };
    const calls: { id: string; line: number; turn: number; done: boolean }[] = [];
    const begin = () => {
      const text = body(`user${events.length}.`);
      const files = rng.int(0, 3) ? [] : [{ kind: "file", name: `file${events.length}.md`, path: "p", size: 1 }];
      head("user");
      want.push(text, ...files.map((f) => `- ${f.name}`));
      put({ type: "user", text, files, turn: ++turn });
      put({ type: "status", status: "running", turn });
      count.saw("files", files.length);
    };
    begin();
    for (let i = rng.int(1, 25); i > 0; i--) {
      const kind = rng.pick(["turn", "into", "text", "text", "thought", "call", "end", "plan", "form", "permission", "usage"] as const);
      log.push(kind);
      const id = `${events.length}`;
      if (kind === "turn") begin();
      if (kind === "into") {
        head("user");
        want.push(`into${id}.`);
        put({ type: "user", text: `into${id}.`, turn, ...(rng.int(0, 1) ? { joined: true } : {}) });
      }
      if (kind === "text") {
        // Text in a row is one reply.
        if (events.at(-1)!.type === "text") continue;
        const text = body(`reply${id}.`);
        const at = rng.int(0, text.length);
        head("agent");
        want.push(text);
        for (const chunk of [text.slice(0, at), text.slice(at)]) put({ type: "text", text: chunk });
        count.saw("a reply in chunks", at > 0 && at < text.length);
      }
      if (kind === "thought") put({ type: "thought", text: "THOUGHT" });
      if (kind === "usage") put({ type: "usage", tokens: 1 });
      if (kind === "call") {
        head("agent");
        calls.push({ id: `c${id}`, line: want.push(`- call${id}. · Running`) - 1, turn, done: false });
        put({ type: "tool", id: `c${id}`, title: `call${id}.`, status: "in_progress", output: "OUTPUT" });
      }
      const open = calls.filter((c) => !c.done);
      if (kind === "end" && open.length) {
        const c = rng.pick(open);
        c.done = true;
        const failed = rng.int(0, 1) === 1;
        want[c.line] = want[c.line].replace("Running", failed ? "Failed" : "Completed");
        put({ type: "tool", id: c.id, status: failed ? "failed" : "completed", ...(rng.int(0, 1) ? { title: `call${c.id.slice(1)}.` } : {}), output: "OUTPUT", terminal: "OUTPUT" });
        count.saw("a call that ended later", true);
        count.saw("a call that ended in a later turn", c.turn < turn);
      }
      if (kind === "permission") put({ type: "permission", id, tool: { id: "none", title: null }, options: [{ id: "PERMISSION", name: "PERMISSION", kind: "allow_once" }] });
      if (kind === "form") {
        const says = rng.int(0, 1) === 1;
        head("agent");
        want.push(`- ask${id}.`, ...(says ? [`- ask${id}.: said${id}.`] : ["**Skipped**"]));
        put({ type: "permission", id: `f${id}`, options: [], questions: [{ id: "q", kind: "text", text: `ask${id}.` }] });
        put({ type: "permission", id: `f${id}`, options: [], ...(says ? { answers: [{ id: "q", text: `said${id}.` }], outcome: { chosen: "accept" } } : { outcome: "cancelled" }) });
        count.saw(says ? "a form answered" : "a form skipped", true);
      }
      if (kind === "plan" && !events.slice(events.findLastIndex((e) => e.type === "status")).some((e) => e.type === "plan")) {
        head("agent");
        want.push(`- [x] step${id}.`);
        put({ type: "plan", steps: [{ content: `step${id}.`, priority: "low", status: "pending" }] });
        put({ type: "plan", steps: [{ content: `step${id}.`, priority: "low", status: "completed" }] });
        count.saw("a plan", true);
      }
    }
    const write = async (size: () => number) => {
      const t = new Transcript("Agent");
      let out = "";
      for (let i = 0; i < events.length; ) {
        const n = size();
        for await (const more of t.add(events.slice(i, i + n))) out += more;
        i += n;
      }
      for await (const more of t.end()) out += more;
      return out;
    };
    const text = await write(() => events.length);
    expect(await write(() => rng.int(1, 7))).toBe(text);
    let from = 0;
    for (const w of want) {
      const whole = /^(user|reply)/.test(w) ? await ExportFile.closed(w) : w;
      count.saw("a fence or HTML left open", whole !== w);
      const at = text.indexOf(`${whole}\n`, from) >= 0 || whole === w ? text.indexOf(whole, from) : -1;
      expect([w, at >= 0]).toEqual([w, true]);
      from = at + w.length;
      const token = /[a-z]+\d+\.(?=\n|$| )/.exec(w)?.[0];
      if (token && /^(user|into|reply|call)/.test(token)) expect([token, text.split(token).length]).toEqual([token, 2]);
    }
    expect(["THOUGHT", "OUTPUT", "PERMISSION"].filter((s) => text.includes(s))).toEqual([]);
    expect(text.match(/^## /gm)?.length).toBe(heads);
  });
  count.all();
});

test("T226: a thread of 100,000 events, all in one turn or in many, comes in slices of at most 500 blocks", async () => {
  for (const every of [100, Infinity]) {
    const t = new Transcript("Agent");
    let [slices, longest, calls] = [0, 0, 0];
    let [worst, since, from] = [0, Date.now(), Date.now()];
    // A timer in a test may take a frame, so only a long stretch rests.
    const rest = async () => {
      worst = Math.max(worst, Date.now() - from);
      if (Date.now() - since > 200) {
        await new Promise<void>((go) => setTimeout(go, 0));
        since = Date.now();
      }
      from = Date.now();
    };
    const take = async (out: AsyncIterable<string>) => {
      for await (const s of out) {
        [slices, longest, calls] = [slices + 1, Math.max(longest, s.split("\n- Read").length + s.split("\nreply").length - 2), calls + s.split("\n- Read").length - 1];
        await rest();
      }
      await rest();
    };
    for (let i = 0; i < 100_000; i += 200) {
      await take(t.add(Array.from({ length: 200 }, (_, k): ThreadEvent => {
        const e = { seq: i + k + 1, at: 0 };
        if ((i + k) % every === 0) return { ...e, type: "user", text: "q", turn: (i + k) / every + 1 || 1 };
        return k % 2 ? { ...e, type: "text", text: "reply" } : { ...e, type: "tool", id: `t${i + k}`, title: "Read a.txt", status: "completed", output: "OUTPUT" };
      })));
    }
    await take(t.end());
    console.info(`export: a message every ${every} events, at most ${worst} ms at a stretch`);
    expect([every, longest <= 500, slices >= (every === 100 ? 1000 : 200), calls]).toEqual([every, true, true, every === 100 ? 49_000 : 49_999]);
  }
});

test("T226: once an export is called off no text more is looked into, and until then each is", async () => {
  const stop = new AbortController();
  const { wait, done } = stoppable(stop.signal);
  let begun = 0;
  const t = new Transcript("Agent", (begin) => wait(() => (begun++, begin())));
  const turn = (seq: number) => [{ seq, at: 0, type: "user", text: "a\n```", turn: seq }] as ThreadEvent[];
  for await (const _ of t.add([...turn(1), ...turn(2)])) expect(begun).toBe(1);
  stop.abort(new Error("called off"));
  let said = "";
  try {
    for await (const _ of t.end()) said = "went on";
  } catch (e) {
    said = String(e);
  }
  done();
  expect([begun, said]).toEqual([1, "Error: called off"]);
});

test("T226 property: the file name is one every system takes, and keeps a plain title as it is", async () => {
  expect(["Fix the login", "修复：登录 / 超时?", "", "...", "con", "a\nb", "NUL.txt", "x. "].map(fileName)).toEqual(["Fix the login.md", "修复：登录 超时.md", "session.md", "session.md", "_con.md", "a b.md", "_NUL.txt.md", "x.md"]);
  await forAll(500, (rng) => {
    const title = Array.from({ length: rng.int(0, 90) }, () => rng.pick([..."ab .<>:\"/\\|?*\u0000\n\t中😀~-"])).join("");
    const name = fileName(title);
    expect([/^[^\u0000-\u001f<>:"/\\|?*]+\.md$/u.test(name), /^[. ]/.test(name), /[. ]\.md$/.test(name), [...name].length <= 64]).toEqual([true, false, false, true]);
  });
});

test("T226: phones, where NSH neither saves nor shares a file, have no export", () => {
  const system = platform as { os: string; desktop: boolean };
  const was = { os: system.os, desktop: system.desktop };
  const made = () => createExport({ coreFor: () => null, names: () => ({ agent: "a", model: null }), onFailed: () => {} }) !== undefined;
  try {
    expect([["ios", false], ["android", false], ["windows", true], ["macos", true], ["linux", true]].map(([os, desktop]) => (Object.assign(system, { os, desktop }), made()))).toEqual([false, false, true, true, true]);
  } finally {
    Object.assign(system, was);
  }
});
