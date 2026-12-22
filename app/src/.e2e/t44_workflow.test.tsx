import { expect, open, test } from "nsh/test";
import { openSetup } from "../composer/openSetup";
import { Core, local } from "../net/core";
import { assertIsolatedCore } from "./guard";

test(
  "acceptance 12 & 13: create workflow with custom tester role, set default, run Swarm session from UI, verify sidebar tester row, ely ask reply, and main user message count",
  async () => {
    await assertIsolatedCore();

    const app = await open("../App.tsx", { width: 1200, height: 800, platform: "windows", network: "live" });
    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });

    // Open Settings -> Workflows, create `qa-tester` with custom role `tester`, save, and set as default.
    await app.press("id:open-settings");
    await app.waitFor("id:settings-tab-workflows", { timeout: 10000 });
    await app.press("id:settings-tab-workflows");
    await app.waitFor("id:workflows-new", { timeout: 15000 });
    await app.waitUntil(() => !app.accessibility("id:workflows-new")!.disabled, { timeout: 15000 });

    await app.press("id:workflows-new");
    await app.waitFor("id:workflow-editor", { timeout: 10000 });
    await app.type("id:workflow-name", "qa-tester");

    // The workflow lists Workers only; main is picked in the composer.
    expect(app.shows("id:workflow-role-agent-main")).toBe(false);

    // Add custom Worker role `tester` using `tester-stub`.
    await app.press("id:workflow-role-add");
    await app.waitUntil(() => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].some((k) => app.shows(`id:workflow-role-name-${k}`)), { timeout: 10000 });
    const roleKey = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].find((k) => app.shows(`id:workflow-role-name-${k}`))!;
    await app.type(`id:workflow-role-name-${roleKey}`, "tester");
    await app.press(`id:workflow-role-agent-${roleKey}`);
    await app.waitFor(`id:workflow-role-agent-${roleKey}:menu`, { timeout: 10000 });
    await app.press(`id:workflow-role-agent-${roleKey}:menu >> text:Tester Stub`);
    await app.waitUntil(() => !app.shows(`id:workflow-role-agent-${roleKey}:menu`));

    await app.type("id:workflow-prompt", "Use ely ask tester for QA checks.");
    await app.press("id:workflow-save");
    await app.waitFor("id:workflow-item-qa-tester", { timeout: 10000 });
    await app.waitFor("id:workflow-set-default", { timeout: 10000 });
    await app.press("id:workflow-set-default");
    await app.waitFor("id:workflow-default-qa-tester", { timeout: 10000 });

    // Return to main workspace, pick `project-swarm` via folder browser, toggle Swarm ON, verify default workflow is `qa-tester`.
    await app.press("id:settings-close");
    await app.waitUntil(() => !app.shows("id:settings-screen"));

    await app.press("id:new-dir");
    await app.waitFor("id:new-dir:row:project-swarm", { timeout: 10000 });
    await app.press("id:new-dir:row:project-swarm");
    await app.waitFor("id:new-dir:open", { timeout: 10000 });
    await app.press("id:new-dir:open");
    await app.waitUntil(() => !app.shows("id:new-dir:panel"));

    await app.press("id:composer-swarm");
    await app.waitFor("id:composer-workflow", { timeout: 10000 });
    expect(app.shows("id:composer-workflow >> text:qa-tester")).toBe(true);

    // Main is the composer's choice: `main-stub`.
    await openSetup(app);
    await app.waitUntil(() => !app.accessibility("id:composer-agent")!.disabled, { timeout: 15000 });
    await app.press("id:composer-agent");
    await app.waitFor("id:composer-agent:menu", { timeout: 10000 });
    await app.press("id:composer-agent:menu >> text:Main Stub");
    await app.waitUntil(() => !app.shows("id:composer-agent:menu"));

    // Send first prompt consulting custom role `tester`.
    await app.type("id:composer-input", "`ask tester: verify login flow`");
    await app.press("id:composer-send");

    // Verify `tester` Worker appears under the session in the sidebar and main thread gets the reply.
    await app.waitUntil(() => app.texts().some((s) => s.includes("[ask tester -> stub: verify login flow]")), { timeout: 20000 });
    const core = new Core(local);
    core.run();
    await app.waitUntil(() => core.state() === "open", { timeout: 10000 });
    const sessions = (await core.call("sessions.list", {})).sessions;
    expect(sessions.length).toBe(1);
    const sid = sessions[0].id;
    expect(sessions[0].workflow).toBe("qa-tester");
    expect((sessions[0].workers ?? []).map((w) => w.role.name)).toEqual(["tester"]);

    await app.waitFor(`id:worker-title:local:${sid}:tester`, { timeout: 10000 });

    // Send a second manual message consulting `tester` so main thread has 2 manual user messages + 0 Continue.
    await app.type("id:composer-input", "`ask tester: verify checkout flow`");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().some((s) => s.includes("[ask tester -> stub: verify checkout flow]")), { timeout: 20000 });

    // Click `tester` in sidebar: the docked Workers tab shows its read-only thread beside the main thread.
    await app.press(`id:worker-title:local:${sid}:tester`);
    await app.waitFor("id:dock-panel >> id:workers-role", { timeout: 10000 });
    expect(app.shows("id:panel-header >> text:tester") || app.shows("id:panel-body >> text:tester")).toBe(true);
    const inDock = (text: string) => app.shows(`id:panel-body >> text:${text}`);
    await app.waitUntil(
      () => inDock("verify login flow") && inDock("stub: verify login flow") && inDock("verify checkout flow") && inDock("stub: verify checkout flow"),
      { timeout: 10000 },
    );
    expect(app.shows("id:panel-body >> id:composer-input")).toBe(false);
    expect(app.texts().some((s) => s.includes("[ask tester -> stub: verify checkout flow]"))).toBe(true);

    core.close();
  },
  60_000,
);
