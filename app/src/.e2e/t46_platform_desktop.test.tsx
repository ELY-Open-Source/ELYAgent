import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, open, test } from "nsh/test";
import { Core, local } from "../net/core";
import { assertIsolatedCore } from "./guard";

type Desktop24Cfg = {
  folder: string;
  prompt: string;
  swarmSid?: string;
  workerRole?: string;
  earlierReply?: string;
  workerReply?: string;
  workerBlockKey?: string;
};

test(
  "acceptance 24 & 23 (desktop native target): Acceptance 2 one-turn without workers, plus <= 2 clicks to Worker latest reply",
  async () => {
    await assertIsolatedCore();
    const cfg = JSON.parse(await readFile(`${homedir()}/.config/ely/t46_desktop.json`, "utf8")) as Desktop24Cfg;

    const app = await open("../App.tsx", { network: "live" });
    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });

    // Optional Acceptance 23 check: <= 2 clicks from launch to Worker's latest reply in visible viewport.
    if (cfg.swarmSid && cfg.workerRole && cfg.workerReply && cfg.workerBlockKey) {
      expect(cfg.earlierReply).not.toBe(cfg.workerReply);
      const sessionRow = `id:session:local:${cfg.swarmSid}`;
      await app.waitFor(sessionRow, { timeout: 15000 });
      // Click 1: select Swarm session.
      await app.press(sessionRow);
      const workerRow = `id:worker-title:local:${cfg.swarmSid}:${cfg.workerRole}`;
      await app.waitFor(workerRow, { timeout: 10000 });
      // Click 2: open Worker thread and verify latest reply sits inside the visible Flow viewport.
      await app.press(workerRow);
      const latestSel = `id:block:${cfg.workerBlockKey}`;
      await app.waitFor(latestSel, { timeout: 10000 });
      await app.waitUntil(() => app.shows(`${latestSel} >> text:${cfg.workerReply}`), { timeout: 10000 });
      const flowBox = app.layout("id:workers-panel >> id:flow")!;
      const latestBox = app.layout(latestSel)!;
      // Inside the pane by its frame: a real window at a fractional scale flags whole views as `clipped`.
      expect(latestBox.x).toBeGreaterThanOrEqual(flowBox.x);
      expect(latestBox.x + latestBox.width).toBeLessThanOrEqual(flowBox.x + flowBox.width);
      expect(latestBox.y).toBeGreaterThanOrEqual(flowBox.y - 1);
      expect(latestBox.y + latestBox.height).toBeLessThanOrEqual(flowBox.y + flowBox.height + 1);
      await app.press("id:new-session");
      await app.waitFor("id:new-dir", { timeout: 10000 });
    }

    // Acceptance 2: pick folder, leave Goal & Swarm unchecked, send 1 message -> 1 turn, no Workers, status waiting.
    await app.waitUntil(() => app.accessibility("id:new-dir")?.disabled === false, { timeout: 15000 });
    await app.press("id:new-dir");
    await app.waitFor("id:new-dir:panel", { timeout: 10000 });
    await app.waitUntil(() => app.shows("id:new-dir:item:0") || app.shows(`id:new-dir:row:${cfg.folder}`), { timeout: 10000 });
    if (app.shows("id:new-dir:item:0")) {
      let last = 0;
      while (app.shows(`id:new-dir:item:${last + 1}`)) last += 1;
      await app.press(`id:new-dir:item:${last}`);
    }
    await app.waitFor(`id:new-dir:row:${cfg.folder}`, { timeout: 10000 });
    await app.press(`id:new-dir:row:${cfg.folder}`);
    await app.waitFor("id:new-dir:open", { timeout: 10000 });
    await app.press("id:new-dir:open");
    await app.waitUntil(() => !app.shows("id:new-dir:panel"));

    await app.type("id:composer-input", cfg.prompt);
    await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled, { timeout: 15000 });
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().includes(`stub: ${cfg.prompt}`), { timeout: 20000 });

    const core = new Core(local);
    core.run();
    await app.waitUntil(() => core.state() === "open", { timeout: 10000 });
    const sessions = (await core.call("sessions.list", {})).sessions;
    const created = sessions.find((s) => s.title === cfg.prompt);
    expect(created).toBeDefined();
    expect(created!.status).toBe("waiting");
    expect(created!.goal).toBe(false);
    expect(created!.workflow ?? null).toBe(null);
    expect(created!.workers ?? []).toEqual([]);

    const events = await core.call("thread.read", { session: created!.id, thread: "main" });
    expect(events.map((e) => (e.type === "status" ? `status:${e.status}` : e.type === "text" || e.type === "user" ? `${e.type}:${e.text}` : e.type))).toEqual([
      `user:${cfg.prompt}`,
      "status:running",
      `text:stub: ${cfg.prompt}`,
      "usage",
      "status:waiting",
    ]);
    core.close();
  },
  90_000,
);
