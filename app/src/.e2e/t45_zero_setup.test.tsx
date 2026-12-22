import { expect, open, test } from "nsh/test";
import { Core, local } from "../net/core";
import { assertIsolatedCore } from "./guard";

const IDLE = "asset:/src/tray/idle.svg";
const RUNNING = "asset:/src/tray/running.svg";

test(
  "acceptance 17 & 2: desktop connects to local Core with zero connection setup, sends via UI Composer with no toggles, runs 1 turn with no Workers, ends waiting",
  async () => {
    await assertIsolatedCore();
    const icons: string[] = [];
    const record = (options: { icon: { url: string } }) => void (icons[icons.length - 1] === options.icon.url || icons.push(options.icon.url));
    const app = await open("../App.tsx", {
      width: 1200,
      height: 800,
      platform: "windows",
      network: "live",
      modules: { "nsh/desktop": { "Tray.set": record } },
    });

    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });
    expect(icons).toEqual([IDLE]);

    await app.waitUntil(() => app.accessibility("id:new-dir")?.disabled === false, { timeout: 15000 });
    await app.press("id:new-dir");
    await app.waitFor("id:new-dir:row:project-zero", { timeout: 10000 });
    await app.press("id:new-dir:row:project-zero");
    await app.waitFor("id:new-dir:open", { timeout: 10000 });
    await app.press("id:new-dir:open");
    await app.waitUntil(() => !app.shows("id:new-dir:panel"));

    await app.type("id:composer-input", "hello zero setup");
    await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled, { timeout: 15000 });
    await app.press("id:composer-send");

    await app.waitUntil(() => app.texts().includes("stub: hello zero setup"), { timeout: 20000 });
    await app.waitUntil(() => icons.length === 3, { timeout: 15000 });
    expect(icons).toEqual([IDLE, RUNNING, IDLE]);
    expect(app.shows("id:conn")).toBe(false);

    const core = new Core(local);
    core.run();
    await app.waitUntil(() => core.state() === "open", { timeout: 10000 });
    const sessions = (await core.call("sessions.list", {})).sessions;
    expect(sessions.length).toBe(1);
    const s = sessions[0];
    expect(s.status).toBe("waiting");
    expect(s.goal).toBe(false);
    expect(s.workflow ?? null).toBe(null);
    expect(s.workers ?? []).toEqual([]);

    const events = await core.call("thread.read", { session: s.id, thread: "main" });
    expect(events.map((e) => (e.type === "status" ? `status:${e.status}` : e.type === "text" || e.type === "user" ? `${e.type}:${e.text}` : e.type))).toEqual([
      "user:hello zero setup",
      "status:running",
      "text:stub: hello zero setup",
      "usage",
      "status:waiting",
    ]);
    core.close();
  },
  60_000,
);
