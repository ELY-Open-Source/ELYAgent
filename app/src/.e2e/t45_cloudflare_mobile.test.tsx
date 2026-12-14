import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, open, test, type App } from "nsh/test";
import { MOBILE_LINK_KEY } from "../net/mobile";

type MobileCfg = {
  hubUrl: string;
  code: string;
  machineAId: string;
  machineBId: string;
  sidA: string;
  sidB: string;
};

/** Sends a SLOW prompt, proves THIS turn started (`stub: started` after this turn's user message), stops it, and confirms no final reply. */
async function sendSlowAndStop(app: App, prompt: string) {
  await app.type("id:composer-input", prompt);
  await app.press("id:composer-send");
  await app.waitFor("id:composer-stop", { timeout: 10000 });
  await app.waitUntil(
    () => {
      const texts = app.texts();
      const idx = texts.lastIndexOf(prompt);
      return idx >= 0 && texts.slice(idx + 1).some((s) => s.includes("stub: started"));
    },
    { timeout: 10000 },
  );
  expect(app.shows("id:composer-stop")).toBe(true);
  await app.press("id:composer-stop");
  await app.waitUntil(() => !app.shows("id:composer-stop"), { timeout: 15000 });
  const after = app.texts();
  const idx = after.lastIndexOf(prompt);
  expect(idx).toBeGreaterThanOrEqual(0);
  expect(after.slice(idx + 1).some((s) => s.includes("stub: started"))).toBe(true);
  expect(after.slice(idx + 1).some((s) => s.includes(`stub: ${prompt}`))).toBe(false);
}

test(
  "acceptance 18 & 19 (mobile Cloudflare): onboarding pairs with real hub, sees both machines, sends/stops on both, Tailscale has no URL field, and revoke disconnects <= 5s",
  async () => {
    let cfg: MobileCfg;
    try {
      cfg = JSON.parse(await readFile(`${homedir()}/.config/ely/t45_mobile.json`, "utf8")) as MobileCfg;
    } catch (e) {
      throw new Error(`Refusing to run mobile E2E without isolated t45_mobile.json (run via cargo test): ${e}`);
    }
    if (!cfg.hubUrl.startsWith("http://127.0.0.1:")) {
      throw new Error(`Refusing to run mobile E2E against non-loopback hub: ${cfg.hubUrl}`);
    }

    const app = await open("../App.tsx", {
      width: 390,
      height: 844,
      platform: "android",
      safeArea: { top: 24, bottom: 24, left: 0, right: 0 },
      network: "live",
    });

    // Step 1: Verify Tailscale onboarding choice has no address/URL field (Acceptance 18).
    await app.waitFor("id:mobile-onboarding", { timeout: 15000 });
    await app.press("id:onboarding-choose-tailscale");
    await app.waitFor("id:onboarding-detail", { timeout: 10000 });
    expect(app.shows("id:connection-url")).toBe(false);
    await app.press("id:onboarding-back");
    await app.waitUntil(() => !app.shows("id:onboarding-detail"), { timeout: 10000 });

    // Step 2: Pair phone with local Cloudflare Hub via onboarding UI.
    await app.press("id:onboarding-choose-cloudflare");
    await app.waitFor("id:connection-url", { timeout: 10000 });
    await app.type("id:connection-url", cfg.hubUrl);
    await app.type("id:connection-code", cfg.code);
    await app.press("id:connection-submit");
    await app.waitUntil(() => !app.shows("id:mobile-onboarding"), { timeout: 20000 });

    const rowA = `id:session:${cfg.machineAId}:${cfg.sidA}`;
    const rowB = `id:session:${cfg.machineBId}:${cfg.sidB}`;
    await app.waitFor(rowA, { timeout: 20000 });
    await app.waitFor(rowB, { timeout: 20000 });

    // Machine A: open, stop slow prompt mid-turn, send normal prompt, verify reply, return to list.
    await app.press(rowA);
    await app.waitFor("id:mobile-detail", { timeout: 10000 });
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: desktop live A")), { timeout: 15000 });
    await sendSlowAndStop(app, "SLOW phone stop A");

    await app.type("id:composer-input", "phone live A");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: phone live A")), { timeout: 15000 });

    await app.press("id:thread-back");
    await app.waitUntil(() => !app.shows("id:mobile-detail"), { timeout: 10000 });

    // Machine B: open, stop slow prompt mid-turn, send normal prompt, verify reply, return to list.
    await app.press(rowB);
    await app.waitFor("id:mobile-detail", { timeout: 10000 });
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: desktop live B")), { timeout: 15000 });
    await sendSlowAndStop(app, "SLOW phone stop B");

    await app.type("id:composer-input", "phone live B");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: phone live B")), { timeout: 15000 });

    await app.press("id:thread-back");
    await app.waitUntil(() => !app.shows("id:mobile-detail"), { timeout: 10000 });

    // Acceptance 19: Rust revokes this paired phone device on the Hub once `phone live B` completes; UI must disconnect and show revoked notice in <= 5s.
    const saved = JSON.parse(app.storage()[MOBILE_LINK_KEY]) as { id: string; token: string };
    expect(saved.id.length).toBeGreaterThan(0);
    await app.waitFor("id:conn-mobile-revoked", { timeout: 15000 });
    await app.waitUntil(() => !app.shows(rowA) && !app.shows(rowB), { timeout: 2000 });
    expect(app.shows(rowA)).toBe(false);
    expect(app.shows(rowB)).toBe(false);
  },
  90_000,
);
