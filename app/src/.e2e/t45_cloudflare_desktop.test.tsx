import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, open, test, type App } from "nsh/test";
import { assertIsolatedCore } from "./guard";

type DesktopCfg = { machineBId: string; sidA: string; sidB: string };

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
  "acceptance 18 (desktop Cloudflare): sees sessions on both Machine A (local) and Machine B (remote), sends messages and stops mid-turn on both",
  async () => {
    await assertIsolatedCore();
    const cfg = JSON.parse(await readFile(`${homedir()}/.config/ely/t45_desktop.json`, "utf8")) as DesktopCfg;

    const app = await open("../App.tsx", { width: 1200, height: 800, platform: "windows", network: "live" });
    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });

    const rowA = `id:session:local:${cfg.sidA}`;
    const rowB = `id:session:${cfg.machineBId}:${cfg.sidB}`;
    await app.waitFor(rowA, { timeout: 20000 });
    await app.waitFor(rowB, { timeout: 20000 });

    // Select remote Machine B session: stop slow prompt mid-turn, then send normal prompt and get reply.
    await app.press(rowB);
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: init on machine B")), { timeout: 15000 });
    await sendSlowAndStop(app, "SLOW desktop stop B");

    await app.type("id:composer-input", "desktop live B");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: desktop live B")), { timeout: 15000 });

    // Select local Machine A session: stop slow prompt mid-turn, then send normal prompt and get reply.
    await app.press(rowA);
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: init on machine A")), { timeout: 15000 });
    await sendSlowAndStop(app, "SLOW desktop stop A");

    await app.type("id:composer-input", "desktop live A");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().some((s) => s.includes("stub: desktop live A")), { timeout: 15000 });
  },
  90_000,
);
