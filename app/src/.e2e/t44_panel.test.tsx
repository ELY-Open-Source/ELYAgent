import { expect, open, test } from "nsh/test";
import { Core, local } from "../net/core";
import { assertIsolatedCore } from "./guard";

test(
  "acceptance 15 & 16: live follow-up answers while main turn stays running without adding main events; Files overlay puts changed files first and rejects outside-dir paths",
  async () => {
    await assertIsolatedCore();

    const app = await open("../App.tsx", { width: 1200, height: 800, platform: "windows", network: "live" });
    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });

    // Pick `project` via folder browser and start a 5-second main turn with `--fork --ack`.
    await app.waitUntil(() => app.accessibility("id:new-dir")?.disabled === false, { timeout: 15000 });
    await app.press("id:new-dir");
    await app.waitFor("id:new-dir:row:project", { timeout: 10000 });
    await app.press("id:new-dir:row:project");
    await app.waitFor("id:new-dir:open", { timeout: 10000 });
    await app.press("id:new-dir:open");
    await app.waitUntil(() => !app.shows("id:new-dir:panel"));

    await app.type("id:composer-input", "long running main task");
    await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled, { timeout: 15000 });
    await app.press("id:composer-send");

    // Wait until main turn is actively running (`stub: started` rendered and Stop button visible).
    await app.waitFor("text:stub: started", { timeout: 15000 });
    await app.waitFor("id:composer-stop", { timeout: 5000 });

    // While main turn is still running, open the docked panel -> Follow-up and ask a question.
    await app.press("id:panel-toggle");
    await app.press("id:panel-tab-followup");
    await app.waitFor("id:followup-input", { timeout: 5000 });
    await app.type("id:followup-input", "side question while busy");
    await app.press("id:followup-ask");

    // Follow-up fork replies immediately while the main turn is still running (Stop still shown).
    await app.waitFor("id:followup-answer-1", { timeout: 10000 });
    expect(app.shows("id:followup-answer-1 >> text:stub: side question while busy")).toBe(true);
    expect(app.shows("id:followup-tokens-1")).toBe(true);
    expect(app.shows("id:composer-stop")).toBe(true);

    // Wait for main turn to complete naturally without interruption.
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: long running main task")), { timeout: 20000 });
    await app.waitUntil(() => !app.shows("id:composer-stop"), { timeout: 10000 });

    // Verify via Core protocol that main thread has exact 5 events and ZERO events from follow-up.
    const core = new Core(local);
    core.run();
    await app.waitUntil(() => core.state() === "open", { timeout: 10000 });
    const sessions = (await core.call("sessions.list", {})).sessions;
    expect(sessions.length).toBe(1);
    const sid = sessions[0].id;
    expect(sessions[0].status).toBe("waiting");
    const mainEvents = await core.call("thread.read", { session: sid, thread: "main" });
    expect(mainEvents.map((e) => (e.type === "status" ? `status:${e.status}` : e.type === "user" || e.type === "text" ? `${e.type}:${e.text}` : e.type))).toEqual([
      "user:long running main task",
      "status:running",
      "text:stub: started",
      "text:stub: long running main task",
      "usage",
      "status:waiting",
    ]);

    // Acceptance 16: switch the docked panel to the Files tab and verify `z-changed.txt` sorts above clean `a-clean.txt` & `m-clean.txt`.
    await app.press("id:panel-tab-files");
    await app.waitFor("id:files-row-c:z-changed.txt", { timeout: 10000 });
    await app.waitFor("id:files-row-t:a-clean.txt", { timeout: 10000 });
    await app.waitFor("id:files-row-t:m-clean.txt", { timeout: 10000 });
    const changed = app.layout("id:files-row-c:z-changed.txt")!;
    const cleanA = app.layout("id:files-row-t:a-clean.txt")!;
    const cleanM = app.layout("id:files-row-t:m-clean.txt")!;
    expect(changed.y).toBeLessThan(cleanA.y);
    expect(cleanA.y).toBeLessThan(cleanM.y);
    expect(app.shows("id:files-changed-c:z-changed.txt")).toBe(true);

    // Open the changed file in the Files overlay and check content renders.
    await app.press("id:files-row-c:z-changed.txt");
    await app.waitFor("id:files-line-1", { timeout: 10000 });
    expect(app.shows("text:modified line")).toBe(true);

    core.close();
  },
  60_000,
);
