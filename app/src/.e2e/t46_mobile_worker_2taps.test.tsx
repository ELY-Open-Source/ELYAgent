import { readFile } from "fs/promises";
import { homedir } from "os";
import { expect, open, test, type App } from "nsh/test";
import { MOBILE_LINK_KEY } from "../net/mobile";

type Acc23MobileCfg = {
  hubUrl: string;
  token: string;
  machineId: string;
  swarmSid: string;
  workerRole: string;
  earlierReply: string;
  latestReply: string;
  latestBlockKey: string;
};

async function loadCfg(): Promise<Acc23MobileCfg> {
  const cfgPath = `${homedir()}/.config/ely/t46_mobile_acc23.json`;
  let cfg: Acc23MobileCfg;
  try {
    cfg = JSON.parse(await readFile(cfgPath, "utf8")) as Acc23MobileCfg;
  } catch (e) {
    throw new Error(`Refusing to run mobile Acceptance 23 E2E without isolated ${cfgPath} (run via cargo test): ${e}`);
  }
  if (!cfg.hubUrl.startsWith("http://127.0.0.1:")) {
    throw new Error(`Refusing to run mobile Acceptance 23 E2E against non-loopback hub: ${cfg.hubUrl}`);
  }
  return cfg;
}

async function verifyTwoTapsToLatestReply(app: App, cfg: Acc23MobileCfg) {
  expect(cfg.earlierReply).not.toBe(cfg.latestReply);
  const sessionRow = `id:session:${cfg.machineId}:${cfg.swarmSid}`;
  await app.waitFor(sessionRow, { timeout: 15000 });
  // Tap 1: open Swarm session directly from app launch (no drawer toggles or intermediate taps).
  await app.press(sessionRow);
  const jumpBtn = `id:worker-jump:${cfg.workerRole}`;
  await app.waitFor(jumpBtn, { timeout: 10000 });
  // Tap 2: jump directly to Worker thread and verify real mobileWorkerFlow renders latest reply in viewport.
  await app.press(jumpBtn);
  await app.waitFor("id:mobile-worker", { timeout: 10000 });
  await app.waitFor("id:mobile-worker >> id:flow", { timeout: 10000 });
  const latestSel = `id:mobile-worker >> id:block:${cfg.latestBlockKey}`;
  await app.waitFor(latestSel, { timeout: 10000 });
  await app.waitUntil(() => app.shows(`${latestSel} >> text:${cfg.latestReply}`), { timeout: 10000 });

  const flowBox = app.layout("id:mobile-worker >> id:flow")!;
  const latestBox = app.layout(latestSel)!;
  expect(flowBox.height).toBeGreaterThan(0);
  expect(latestBox.clipped).toBe(false);
  expect(latestBox.height).toBeGreaterThan(0);
  expect(latestBox.y).toBeGreaterThanOrEqual(flowBox.y - 1);
  expect(latestBox.y + latestBox.height).toBeLessThanOrEqual(flowBox.y + flowBox.height + 1);
}

test("acceptance 23 (real mobile App portrait 390x844): <= 2 taps from launch to Worker latest reply in visible viewport", async () => {
  const cfg = await loadCfg();
  const link = JSON.stringify({ via: "cloudflare", url: cfg.hubUrl, id: "d_acc23_portrait", token: cfg.token });
  const app = await open("../App.tsx", {
    width: 390,
    height: 844,
    platform: "android",
    safeArea: { top: 24, bottom: 24, left: 0, right: 0 },
    network: "live",
    storage: { [MOBILE_LINK_KEY]: link },
  });
  await verifyTwoTapsToLatestReply(app, cfg);
}, 60_000);

test("acceptance 23 (real mobile App landscape 812x375): <= 2 taps from launch to Worker latest reply in visible viewport", async () => {
  const cfg = await loadCfg();
  const link = JSON.stringify({ via: "cloudflare", url: cfg.hubUrl, id: "d_acc23_landscape", token: cfg.token });
  const app = await open("../App.tsx", {
    width: 812,
    height: 375,
    platform: "ios",
    safeArea: { top: 0, bottom: 21, left: 44, right: 44 },
    network: "live",
    storage: { [MOBILE_LINK_KEY]: link },
  });
  await verifyTwoTapsToLatestReply(app, cfg);
}, 60_000);
