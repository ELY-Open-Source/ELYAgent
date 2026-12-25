import { homedir } from "os";
import { expect, open, test } from "nsh/test";
import { Core, local } from "../net/core";
import type { Session } from "../protocol/Session";
import { assertIsolatedCore } from "./guard";

const SLOW = { timeout: 60_000 };
const FORM = { mode: "form", message: "Set up", requestedSchema: { type: "object", properties: { color: { type: "string", title: "Color", description: "Which color?", oneOf: [{ const: "Red", title: "Red" }] } }, required: ["color"] } };

test("a real thread of messages, a call, a question and a message sent into a turn is exported while another session's running turn goes on in view", async () => {
  await assertIsolatedCore();
  const root = homedir();
  const core = new Core(local);
  core.run();
  const app = await open("../App.tsx", { width: 1200, height: 900, platform: "windows", network: "live", modules: { "nsh/desktop": { pickSavePath: () => `${root}/out.md` } } as never });
  await app.waitUntil(() => core.state() === "open" && core.listed(), SLOW);
  const now = (id: string) => core.sessions().find((s) => s.id === id)!;
  const idle = (id: string) => app.waitUntil(() => now(id)?.status === "waiting", SLOW);
  const until = async (id: string, is: (s: Session) => boolean) => (await app.waitUntil(() => is(now(id)), SLOW), now(id));

  const { id: talk } = await core.call("session.create", { dir: `${root}/talk`, agent: "talker", text: "please `touch made.txt`\n```\nleft open", goal: false });
  await idle(talk);
  await core.call("session.send", { session: talk, text: `\`form ${JSON.stringify(FORM)}\`` });
  const [form] = (await until(talk, (s) => (s.permits?.length ?? 0) > 0)).permits!;
  await core.call("session.permit", { session: talk, id: form, option: "accept", answers: [{ id: "color", picked: ["Red"] }] });
  await idle(talk);
  await core.call("session.send", { session: talk, text: "SLOW build it" });
  await core.call("session.send", { session: talk, text: "by the way" });
  const [queued] = (await until(talk, (s) => (s.queue?.length ?? 0) > 0)).queue!;
  await core.call("session.queue", { session: talk, id: queued.id, action: { kind: "steer" } });
  await idle(talk);

  const { id: watched } = await core.call("session.create", { dir: `${root}/watched`, agent: "watcher", text: "SLOW go", goal: false });
  await app.waitFor(`id:session:local:${watched}`, SLOW);
  await app.press(`id:session:local:${watched}`);
  await app.waitFor("text:stub: started", SLOW);
  await app.rightClick(`id:session:local:${talk}`);
  await app.chooseMenuItem("Export session");
  await app.waitFor("text:Exported", SLOW);
  expect([now(watched).status, app.texts().some((x) => x.includes("stub: SLOW go"))]).toEqual(["running", false]);
  await app.waitUntil(() => app.texts().some((x) => x.includes("stub: SLOW go")), SLOW);
  core.close();
}, 180_000);
