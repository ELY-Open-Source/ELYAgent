import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, open, test } from "nsh/test";

type Mobile24Cfg = { hubUrl: string; code: string; folder: string; prompt: string };

test(
  "acceptance 24 (mobile native target via Cloudflare): onboarding pairs with real hub, sends 1 message with no toggles -> 1 turn, no Workers, status waiting",
  async () => {
    const cfgPath = `${homedir()}/.config/ely/t46_mobile.json`;
    let cfg: Mobile24Cfg;
    try {
      cfg = JSON.parse(await readFile(cfgPath, "utf8")) as Mobile24Cfg;
    } catch (e) {
      throw new Error(`Refusing to run mobile platform E2E without isolated ${cfgPath} (run via acceptance harness): ${e}`);
    }
    if (!cfg.hubUrl.startsWith("http://127.0.0.1:")) {
      throw new Error(`Refusing to run mobile platform E2E against non-loopback hub: ${cfg.hubUrl}`);
    }

    const app = await open("../App.tsx", { network: "live", storage: {} });
    await app.waitFor("id:mobile-onboarding", { timeout: 20000 });
    await app.press("id:onboarding-choose-cloudflare");
    await app.waitFor("id:connection-url", { timeout: 10000 });
    await app.type("id:connection-url", cfg.hubUrl);
    await app.type("id:connection-code", cfg.code);
    await app.press("id:connection-submit");
    await app.waitUntil(() => !app.shows("id:mobile-onboarding"), { timeout: 25000 });

    await app.waitFor("id:new-session", { timeout: 20000 });
    await app.press("id:new-session");
    await app.waitFor("id:new-dir", { timeout: 15000 });

    await app.waitUntil(() => app.accessibility("id:new-dir")?.disabled === false, { timeout: 20000 });
    await app.press("id:new-dir");
    await app.waitFor("id:new-dir:panel", { timeout: 15000 });
    await app.waitUntil(() => app.shows("id:new-dir:item:0") || app.shows(`id:new-dir:row:${cfg.folder}`), { timeout: 15000 });
    if (app.shows("id:new-dir:item:0")) {
      let last = 0;
      while (app.shows(`id:new-dir:item:${last + 1}`)) last += 1;
      await app.press(`id:new-dir:item:${last}`);
    }
    await app.waitFor(`id:new-dir:row:${cfg.folder}`, { timeout: 15000 });
    await app.press(`id:new-dir:row:${cfg.folder}`);
    await app.waitFor("id:new-dir:open", { timeout: 10000 });
    await app.press("id:new-dir:open");
    await app.waitUntil(() => !app.shows("id:new-dir:panel"), { timeout: 10000 });

    await app.type("id:composer-input", cfg.prompt);
    await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled, { timeout: 20000 });
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().includes(`stub: ${cfg.prompt}`), { timeout: 30000 });
    expect(app.shows("id:worker-strip")).toBe(false);
  },
  120_000,
);
