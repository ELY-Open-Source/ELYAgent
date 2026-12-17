import { expect, open, test } from "nsh/test";

const VIEW = { width: 720, height: 400, platform: "windows", locale: "en" } as const;
type App = Awaited<ReturnType<typeof open>>;

async function start(source: "core" | "app") {
  const app = await open("./UpdateCard.fixture.tsx", VIEW);
  await app.host.send("source", source);
  return app;
}

async function offeredByCore(app: App) {
  await app.host.send("online", true);
  await app.waitFor("text:Checking for updates");
  await app.host.send("latest", "0.1.1");
  await app.waitFor("text:Version 0.1.1 available");
}

async function offeredByApp(app: App, install: boolean) {
  await app.waitFor("text:Checking for updates");
  await app.host.send("found", `0.1.3:${install ? "install" : "page"}`);
  await app.waitFor("text:Version 0.1.3 available");
}

test("Linux: the card checks through Core once it is online, opens the release page, and checks again on request", async () => {
  const app = await start("core");
  await app.waitFor("text:Core offline; cannot check for updates");
  expect(app.accessibility("id:settings-update-check")!.disabled).toBe(true);
  await offeredByCore(app);
  expect(app.texts()).toContain("Current version: 0.1.0");
  expect(app.texts()).toContain("Download");
  await app.press("id:settings-update-download");
  await app.waitFor("text:calls:1 opens:1 downloads:0 restarts:0 quits:0");
  await app.host.send("opened", "ok");
  await app.host.send("online", false);
  await app.waitFor("text:Core offline; cannot check for updates");
  expect(app.count("id:settings-update-download")).toBe(0);
  await app.host.send("online", true);
  await app.waitFor("text:Version 0.1.1 available");
  await app.press("id:settings-update-check");
  await app.host.send("latest", "0.1.0");
  await app.waitFor("text:Up to date");
  expect(app.count("id:settings-update-download")).toBe(0);
});

test("a browser that does not open keeps the offer, refused or thrown, and a failed check shows its reason", async () => {
  const app = await start("core");
  await offeredByCore(app);
  await app.press("id:settings-update-download");
  await app.host.send("opened", "refuse");
  await app.waitFor("id:settings-update-open-failed");
  expect(app.count("id:settings-update-download")).toBe(1);
  await app.press("id:settings-update-download");
  await app.waitUntil(() => app.count("id:settings-update-open-failed") === 0);
  await app.host.send("opened", "throw");
  await app.waitFor("id:settings-update-open-failed");
  await app.host.send("online", false);
  await app.waitFor("text:Core offline; cannot check for updates");
  await app.host.send("online", true);
  await app.waitFor("text:Version 0.1.1 available");
  expect(app.count("id:settings-update-open-failed")).toBe(0);
  await app.press("id:settings-update-check");
  await app.host.send("fail", "GitHub releases rate limited (403 Forbidden)");
  await app.waitFor("text:Update check failed: GitHub releases rate limited (403 Forbidden)");
});

test("Windows and macOS: the card downloads with progress, then restarts into the update when no session runs", async () => {
  const app = await start("app");
  expect(app.texts()).toContain("Current version: 0.1.2");
  await offeredByApp(app, true);
  expect(app.texts()).toContain("Notes of 0.1.3");
  expect(app.texts()).toContain("Download update");
  await app.press("id:settings-update-download");
  await app.waitFor("text:Downloading");
  expect(app.accessibility("id:settings-update-check")!.disabled).toBe(true);
  await app.host.send("progress", "50/200");
  await app.waitFor("text:Downloading 25%");
  await app.host.send("downloaded", "ok");
  await app.waitFor("text:Version 0.1.3 ready to install");
  expect(app.texts()).toContain("Restart to update");
  await app.press("id:settings-update-install");
  await app.waitFor("text:Installing 0.1.3");
  await app.waitFor("text:calls:1 opens:0 downloads:1 restarts:1 quits:0");
  await app.host.send("restarted", "the app folder is read-only");
  await app.waitFor("text:Update failed: the app folder is read-only");
});

test("while a session runs the update installs on quit, and restarting is offered again once it ends", async () => {
  const app = await start("app");
  await app.host.send("busy", true);
  await offeredByApp(app, true);
  await app.press("id:settings-update-download");
  await app.host.send("downloaded", "ok");
  await app.waitFor("text:Version 0.1.3 downloaded; session running");
  expect(app.texts()).toContain("Install on quit");
  await app.press("id:settings-update-install");
  await app.waitUntil(() => app.accessibility("id:settings-update-install")?.disabled === true);
  expect(app.accessibility("id:settings-update-check")!.disabled).toBe(true);
  await app.host.send("quitset");
  await app.waitFor("text:Version 0.1.3 will install on quit");
  expect(app.count("id:settings-update-install")).toBe(0);
  expect(app.accessibility("id:settings-update-check")!.disabled).toBe(true);
  expect(app.texts()).toContain("calls:1 opens:0 downloads:1 restarts:0 quits:1");
  await app.host.send("busy", false);
  await app.waitFor("id:settings-update-install");
  expect(app.texts()).toContain("Restart to update");
  await app.press("id:settings-update-install");
  await app.waitFor("text:calls:1 opens:0 downloads:1 restarts:1 quits:1");
});

test("Android: an update the app cannot install opens its page instead of downloading", async () => {
  const app = await start("app");
  await offeredByApp(app, false);
  expect(app.texts()).toContain("Download");
  await app.press("id:settings-update-download");
  await app.waitFor("text:calls:1 opens:1 downloads:0 restarts:0 quits:0");
  await app.host.send("opened", "ok");
  expect(app.count("id:settings-update-open-failed")).toBe(0);
});

test("a failed download shows its reason and checking again replaces it", async () => {
  const app = await start("app");
  await offeredByApp(app, true);
  await app.press("id:settings-update-download");
  await app.host.send("downloaded", "sha256 mismatch");
  await app.waitFor("text:Update failed: sha256 mismatch");
  expect(app.accessibility("id:settings-update-check")!.disabled).toBe(false);
  await app.press("id:settings-update-check");
  await app.waitFor("text:Checking for updates");
  await app.host.send("found", "none:install");
  await app.waitFor("text:Up to date");
});
