import { expect, open, test } from "nsh/test";

const VIEW = { width: 1000, height: 700, platform: "windows", locale: "en" } as const;

test("the first-run card lists installed agents with their state, links to the agents page, and follows the chosen folder", async () => {
  const app = await open("./Onboarding.fixture.tsx", VIEW);
  await app.waitFor("id:onboard-agents-loading");
  await app.host.send("list");
  await app.waitFor("id:onboard-agent-claude");
  expect(app.count("id:onboard-agent-pi")).toBe(0);
  expect(app.accessibility("id:onboard-status-claude")!.label).toBe("Ready");
  expect(app.accessibility("id:onboard-status-codex")!.label).toBe("Needs sign-in");
  expect(app.accessibility("id:onboard-status-gemini")!.label).toBe("Disabled");
  expect(app.accessibility("id:onboard-status-kimi")!.label).toBe("Needs sign-in");
  expect(app.accessibility("id:onboard-status-old")!.label).toBe("Unusable");
  await app.press("id:onboard-manage");
  await app.waitFor("text:managed:1 reloads:0");
  expect(app.texts()).toContain("Choose a folder from the input bar below.");
  await app.host.send("dir", "/home/me/proj");
  await app.waitFor("text:Selected: proj");
  await app.host.send("none");
  await app.waitFor("id:onboard-agents-none");
});

test("a self-check keeps the card listing again until it ends, and a failed list offers a retry", async () => {
  const app = await open("./Onboarding.fixture.tsx", VIEW);
  await app.host.send("probing");
  await app.waitFor("id:onboard-agent-new");
  expect(app.accessibility("id:onboard-status-new")!.label).toBe("Checking");
  expect(app.count("id:onboard-agents-none")).toBe(0);
  await app.waitFor("text:managed:0 reloads:1", { timeout: 5000 });
  await app.host.send("fail", true);
  await app.waitFor("id:onboard-agents-failed");
  await app.press("id:onboard-retry");
  await app.waitUntil(() => app.texts().some((x) => /reloads:[2-9]/.test(x)));
});
