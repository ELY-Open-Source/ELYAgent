import { expect, open, test, type App } from "nsh/test";
import { forAll } from "./prop";
import { tally } from "./tally";

type Asked = { link: number; machine: string; id: number; method: string; params?: Record<string, unknown> };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };
const SESSION = { id: "s", dir: "/w/p", agent: "a", title: "title s", status: "waiting", goal: false, created: 1, active: 1, rev: 1 };
const FILES = ["src/a.ts", "src/ab.ts", "lib/a", "readme", "src/b/a.md"];

/** The whole app on one session of a Core the test plays, which finds FILES by a plain search; `asked` is every request it got. */
async function whole(): Promise<{ app: App; asked: Asked[]; answer: () => Promise<void> }> {
  const asked: Asked[] = [];
  let due: Asked[] = [];
  const reply = (a: Asked): unknown => {
    if (a.method === "dial") return { type: "hello", version: 4 };
    const results: Record<string, unknown> = {
      "sessions.list": { sessions: [SESSION], more: false }, "agents.list": { agents: [AGENT], catalog: null }, "workflows.list": [], "automations.list": [], "skills.list": { skills: [], more: false },
      "link.get": { via: null, online: false, revoked: false, expired: false }, "session.git": null, "thread.read": [],
      "files.find": { entries: FILES.filter((f) => f.includes(String(a.params?.query))).map((path) => ({ path, dir: false, changed: false })), truncated: false },
      "files.tree": FILES.map((path) => ({ path, dir: false, changed: false })),
    };
    return a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method] } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } };
  };
  const app = await open("./App.props.fixture.tsx", {
    width: 1200, height: 800, platform: "windows", reducedMotion: true,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: {
        connect: (url: string) => {
          if (url.startsWith("ask:")) {
            const a = JSON.parse(url.slice(4)) as Asked;
            asked.push(a);
            due.push(a);
          }
          return { url };
        },
      },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const answer = async () => {
    for (let round = 0; round < 12 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) await app.host.send("frames", { link: a.link, frames: [reply(a)] });
    }
  };
  await app.waitUntil(() => asked.length > 0);
  await answer();
  return { app, asked, answer };
}

test("I23 property (B329): what is typed after an @ in the message input is asked of the session's files as a find, never as a listing of a folder, and the menu lists what matches", async () => {
  const seen = tally("some match", "none matches", "nothing typed yet", "a query longer than one letter");
  const queries = ["", "a", "src", "b/", "zz", "read", "ab.t"];
  const sent = new Set<string>();
  let turn = 0;
  await forAll(12, async (rng, log) => {
    const { app, asked, answer } = await whole();
    await app.press("id:session:local:s");
    await answer();
    await app.waitFor("id:composer-input");
    for (let round = 0; round < 3; round++) {
      // Each once, then any.
      const query = turn < queries.length ? queries[turn++] : rng.pick(queries);
      log.push(JSON.stringify(query));
      await app.clear("id:composer-input");
      await answer();
      const from = asked.length;
      await app.type("id:composer-input", `see @${query}`);
      const finds = () => asked.slice(from).filter((a) => a.method.startsWith("files."));
      await app.waitUntil(() => finds().some((a) => a.params?.query === query || a.method !== "files.find"), { timeout: 5000 });
      await answer();
      await app.wait(30);
      await answer();
      expect([log.join(), [...new Set(finds().map((a) => a.method))], finds().every((a) => a.params?.session === "s" && query.startsWith(String(a.params?.query)))]).toEqual([log.join(), ["files.find"], true]);
      const listed = FILES.filter((f) => app.count(`id:suggest:${f}`) > 0);
      expect([log.join(), listed]).toEqual([log.join(), FILES.filter((f) => f.includes(query))]);
      const last = String(finds().at(-1)!.params!.query);
      expect([log.join(), last]).toEqual([log.join(), query]);
      sent.add(last);
      seen.saw("some match", listed.length > 0 && last !== "");
      seen.saw("none matches", listed.length === 0);
      seen.saw("nothing typed yet", last === "");
      seen.saw("a query longer than one letter", last.length > 1);
    }
  });
  seen.all();
  expect([...sent].sort()).toEqual([...queries].sort());
}, 120_000);
