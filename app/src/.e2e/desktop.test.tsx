import { homedir } from "os";
import { expect, open, test } from "nsh/test";
import { Core, local } from "../net/core";
import { assertIsolatedCore } from "./guard";

const IDLE = "asset:/src/tray/idle.svg";
const RUNNING = "asset:/src/tray/running.svg";

test("acceptance 17: with no setup the app connects to this machine's Core, and one message runs one turn", async () => {
  await assertIsolatedCore();
  const icons: string[] = [];
  const record = (options: { icon: { url: string } }) => void (icons[icons.length - 1] === options.icon.url || icons.push(options.icon.url));
  const app = await open("../App.tsx", { width: 1200, height: 800, platform: "windows", network: "live", modules: { "nsh/desktop": { "Tray.set": record } } });
  await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });
  expect(icons).toEqual([IDLE]);
  // The window has no composer yet, so the message goes from a second client; the window's tray shows it saw the turn live.
  const core = new Core(local);
  core.run();
  await app.waitUntil(() => core.state() === "open", { timeout: 15000 });
  const session = await core.call("session.create", { dir: homedir(), agent: "stub", text: "hello", goal: false });
  expect(session.workers ?? []).toEqual([]);
  await app.waitUntil(() => core.sessions().find((s) => s.id === session.id)?.status === "waiting", { timeout: 30000 });
  await app.waitUntil(() => icons.length === 3, { timeout: 15000 });
  // The window shows the turn's end from its own list; a drop during the turn would have added a running icon after its reconnect.
  await app.waitUntil(() => app.shows(`id:unread:local:${session.id}`) && !app.shows(`id:breath:local:${session.id}`), { timeout: 15000 });
  await app.wait(1000);
  expect(icons).toEqual([IDLE, RUNNING, IDLE]);
  expect(app.shows("id:conn")).toBe(false);
  const events = await core.call("thread.read", { session: session.id, thread: "main" });
  expect(events.map((e) => (e.type === "status" ? `status:${e.status}` : e.type === "text" || e.type === "user" ? `${e.type}:${e.text}` : e.type))).toEqual([
    "user:hello",
    "status:running",
    "text:stub: hello",
    "usage",
    "status:waiting",
  ]);
  expect(core.sessions().find((s) => s.id === session.id)?.workers ?? []).toEqual([]);
  core.close();
});
