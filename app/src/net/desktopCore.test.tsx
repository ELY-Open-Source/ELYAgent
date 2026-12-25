import { expect, open, test } from "nsh/test";

test("a Core left by an in-app update is replaced once idle, trying again every 30 s while Core reports it busy, not sooner on session updates", async () => {
  const answers = ["busy", "busy", "restarted"];
  let realigns = 0;
  const app = await open("./desktopCore.fixture.tsx", {
    platform: "windows",
    clock: {},
    modules: {
      "ely/app": {
        "DesktopCore.ensureStarted": "none",
        "DesktopCore.realign": () => {
          realigns += 1;
          return answers.shift() ?? "current";
        },
      },
    },
  });
  await app.host.send("listed", true);
  await app.waitUntil(() => realigns === 1);
  await app.clock!.fastForward(5_000);
  await app.host.send("running", true);
  await app.host.send("running", false);
  await app.clock!.fastForward(24_000);
  expect(realigns).toBe(1);
  await app.clock!.fastForward(1_000);
  await app.waitUntil(() => realigns === 2);
  await app.host.send("running", true);
  await app.clock!.fastForward(30_000);
  expect(realigns).toBe(2);
  await app.host.send("running", false);
  await app.waitUntil(() => realigns === 3);
  await app.waitFor("text:reconnects:1");
  await app.clock!.fastForward(60_000);
  expect(realigns).toBe(3);
});

test("a Core that speaks an older protocol is replaced though the app cannot list its sessions", async () => {
  let realigns = 0;
  const app = await open("./desktopCore.fixture.tsx", {
    platform: "windows",
    modules: {
      "ely/app": {
        "DesktopCore.ensureStarted": "none",
        "DesktopCore.realign": () => {
          realigns += 1;
          return "restarted";
        },
      },
    },
  });
  await app.waitFor("text:reconnects:0");
  expect(realigns).toBe(0);
  await app.host.send("older", true);
  await app.waitUntil(() => realigns === 1);
  await app.waitFor("text:reconnects:1");
});

test("while another process holds Core's lock (an offline `ely link` signing in) the launcher looks again each grace period, and stops once it started a Core", async () => {
  const answers = ["held", "held", "held", "spawned"];
  let calls = 0;
  const app = await open("./desktopCore.fixture.tsx", {
    platform: "windows",
    clock: {},
    modules: {
      "ely/app": {
        "DesktopCore.ensureStarted": () => {
          calls += 1;
          return answers.shift() ?? "spawned";
        },
        "DesktopCore.realign": () => "current",
      },
    },
  });
  await app.waitUntil(() => calls === 1);
  await app.host.send("state", "unreachable");
  await app.host.send("retry");
  await app.waitUntil(() => calls === 2);
  await app.clock!.fastForward(6_000);
  await app.waitUntil(() => calls === 3);
  await app.clock!.fastForward(6_000);
  await app.waitUntil(() => calls === 4);
  await app.clock!.fastForward(60_000);
  expect(calls).toBe(4);
});

test("T208: once the running Core is settled as current, session updates are not looked at again", async () => {
  let realigns = 0;
  const app = await open("./desktopCore.fixture.tsx", {
    platform: "windows",
    modules: { "ely/app": { "DesktopCore.ensureStarted": "none", "DesktopCore.realign": () => (realigns++, "current") } },
  });
  await app.host.send("listed", true);
  await app.waitUntil(() => realigns === 1);
  await app.host.send("running", true);
  await app.host.send("reads");
  const before = app.texts().find((x) => x.startsWith("reads:"));
  for (const on of [false, true, false]) await app.host.send("running", on);
  await app.host.send("reads");
  expect([app.texts().find((x) => x.startsWith("reads:")), realigns]).toEqual([before, 1]);
});

test("T225: another process holding Core's place for 30 s with no Core answering is told; a retry starts the 30 s again, and a Core that answers or a place that comes free ends it", async () => {
  let answer = "held";
  let calls = 0;
  const app = await open("./desktopCore.fixture.tsx", { platform: "windows", clock: {}, modules: { "ely/app": { "DesktopCore.ensureStarted": () => (calls++, answer), "DesktopCore.realign": () => "current" } } });
  // The place is held and what holds it takes connections, but never says hello.
  await app.host.send("state", "connecting");
  await app.host.send("retry");
  await app.waitUntil(() => calls === 2);
  const pass = async (s: number) => {
    for (let i = 0; i < s; i++) await app.clock!.fastForward(1_000);
  };
  const stuck = () => app.shows("text:stuck:true");
  await pass(29);
  expect(stuck()).toBe(false);
  await pass(1);
  expect(stuck()).toBe(true);
  await pass(20);
  expect(stuck()).toBe(true);
  await app.host.send("retry");
  expect(stuck()).toBe(false);
  await pass(30);
  expect(stuck()).toBe(true);
  await app.host.send("state", "open");
  expect(stuck()).toBe(false);
  await app.host.send("state", "unreachable");
  await app.host.send("retry");
  await pass(31);
  expect(stuck()).toBe(true);
  answer = "spawned";
  await pass(7);
  expect(stuck()).toBe(false);
  await pass(60);
  expect(stuck()).toBe(false);
});
