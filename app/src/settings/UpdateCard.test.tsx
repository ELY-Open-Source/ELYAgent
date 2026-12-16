import { expect, open, test } from "nsh/test";

const VIEW = { width: 720, height: 400, platform: "windows", locale: "en" } as const;

async function offered(app: Awaited<ReturnType<typeof open>>) {
  await app.host.send("online", true);
  await app.waitFor("text:Checking for updates");
  await app.host.send("latest", "0.1.1");
  await app.waitFor("text:Version 0.1.1 available");
}

test("the version card checks once Core is online, offers the newer release's page, and checks again on request", async () => {
  const app = await open("./UpdateCard.fixture.tsx", VIEW);
  await app.waitFor("text:Core offline; cannot check for updates");
  expect(app.accessibility("id:settings-update-check")!.disabled).toBe(true);
  expect(app.texts()).toContain("calls:0 opens:0");
  await offered(app);
  expect(app.texts()).toContain("Current version: 0.1.0");
  await app.press("id:settings-update-download");
  await app.waitFor("text:calls:1 opens:1");
  await app.host.send("opened", "last:ok");
  await app.host.send("online", false);
  await app.waitFor("text:Core offline; cannot check for updates");
  expect(app.count("id:settings-update-download")).toBe(0);
  await app.host.send("online", true);
  await app.waitFor("text:Version 0.1.1 available");
  await app.press("id:settings-update-check");
  await app.waitFor("text:Checking for updates");
  expect(app.count("id:settings-update-download")).toBe(0);
  await app.host.send("latest", "0.1.0");
  await app.waitFor("text:Up to date");
  expect(app.count("id:settings-update-download")).toBe(0);
});

test("a failed check shows Core's reason and a retry replaces it", async () => {
  const app = await open("./UpdateCard.fixture.tsx", VIEW);
  await app.host.send("online", true);
  await app.waitFor("text:Checking for updates");
  await app.host.send("fail", "GitHub releases rate limited (403 Forbidden)");
  await app.waitFor("text:Update check failed: GitHub releases rate limited (403 Forbidden)");
  await app.press("id:settings-update-check");
  await app.waitFor("text:calls:2 opens:0");
  await app.host.send("latest", "0.1.0");
  await app.waitFor("text:Up to date");
});

test("a browser that does not open keeps the version and the download, refused or thrown", async () => {
  const app = await open("./UpdateCard.fixture.tsx", VIEW);
  await offered(app);
  await app.press("id:settings-update-download");
  await app.host.send("opened", "last:refuse");
  await app.waitFor("id:settings-update-open-failed");
  expect(app.texts()).toContain("Version 0.1.1 available");
  expect(app.count("id:settings-update-download")).toBe(1);
  await app.press("id:settings-update-download");
  await app.waitUntil(() => app.count("id:settings-update-open-failed") === 0);
  await app.host.send("opened", "last:throw");
  await app.waitFor("id:settings-update-open-failed");
});

test("a late browser failure is dropped after a newer check, a reconnect, or a second download", async () => {
  const app = await open("./UpdateCard.fixture.tsx", VIEW);
  await offered(app);
  await app.press("id:settings-update-download");
  await app.press("id:settings-update-check");
  await app.host.send("latest", "0.1.2");
  await app.waitFor("text:Version 0.1.2 available");
  await app.host.send("opened", "last:refuse");
  expect(app.count("id:settings-update-open-failed")).toBe(0);
  await app.host.send("reset");
  await app.press("id:settings-update-download");
  await app.press("id:settings-update-download");
  await app.waitFor("text:calls:2 opens:3");
  await app.host.send("opened", "last:ok");
  await app.host.send("opened", "first:throw");
  expect(app.count("id:settings-update-open-failed")).toBe(0);
  await app.host.send("reset");
  await app.press("id:settings-update-download");
  await app.host.send("online", false);
  await app.host.send("online", true);
  await app.waitFor("text:Version 0.1.2 available");
  await app.host.send("opened", "last:refuse");
  expect(app.count("id:settings-update-open-failed")).toBe(0);
  await app.press("id:settings-update-check");
  await app.waitFor("text:Checking for updates");
  await app.host.send("latest", "0.1.2");
  await app.waitFor("text:Version 0.1.2 available");
  expect(app.count("id:settings-update-open-failed")).toBe(0);
});
