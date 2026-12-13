import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, open, test } from "nsh/test";
import { assertIsolatedCore } from "./guard";

type ReconnectCfg = { sid: string };

const EXPECTED = [
  "before-outage-1",
  "stub: before-outage-1",
  "trigger-outage",
  "stub: trigger-outage",
  "during-outage-1",
  "stub: during-outage-1",
  "during-outage-2",
  "stub: during-outage-2",
  "during-outage-3",
  "stub: during-outage-3",
  "after-reconnect",
  "stub: after-reconnect",
];

test(
  "acceptance 21: after a real 60-second disconnect, frontend reconnects automatically and shows every event once in order with zero duplicates or gaps",
  async () => {
    await assertIsolatedCore();
    const cfg = JSON.parse(await readFile(`${homedir()}/.config/ely/t45_reconnect.json`, "utf8")) as ReconnectCfg;

    const app = await open("../App.tsx", { width: 1200, height: 960, platform: "windows", network: "live" });
    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 15000 });

    const row = `id:session:local:${cfg.sid}`;
    await app.waitFor(row, { timeout: 15000 });
    await app.press(row);
    await app.waitUntil(() => app.texts().includes("stub: before-outage-1"), { timeout: 15000 });

    // Send trigger prompt; the Rust harness waits for it to complete, then cuts the proxy for >= 61 real seconds.
    await app.type("id:composer-input", "trigger-outage");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().includes("stub: trigger-outage"), { timeout: 15000 });

    // Confirm frontend observes the disconnect.
    await app.waitFor("id:conn", { timeout: 20000 });
    const droppedAt = Date.now();

    // Wait for automatic reconnect after the >= 60s outage (allow up to 95s for 61s drop + <=8s backoff + resync).
    await app.waitUntil(() => !app.shows("id:conn"), { timeout: 95000 });
    const outageMs = Date.now() - droppedAt;
    expect(outageMs).toBeGreaterThanOrEqual(55_000);

    // Missed turns emitted during the 60s outage must backfill automatically without reloading or clicking.
    await app.waitUntil(() => app.texts().includes("stub: during-outage-3"), { timeout: 20000 });

    // Send one more turn live after reconnect to verify live pushes resumed cleanly.
    await app.type("id:composer-input", "after-reconnect");
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().includes("stub: after-reconnect"), { timeout: 15000 });

    // Verify every message appears strictly once inside the conversation flow in exact vertical order (zero duplicates, zero missing).
    let prevY = -Infinity;
    for (const expected of EXPECTED) {
      const sel = `id:flow >> text:${expected}`;
      expect(app.count(sel)).toBe(1);
      const box = app.layout(sel);
      expect(box).not.toBeNull();
      expect(box!.y).toBeGreaterThan(prevY);
      prevY = box!.y;
    }
  },
  150_000,
);
