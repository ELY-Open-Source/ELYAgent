import { expect, open, test } from "nsh/test";

const VIEW = { width: 1120, height: 720, platform: "windows" } as const;

test("new session selects online machines only, deduplicates recent dirs per machine, clears dir on machine switch, and gates Send on non-blank dir", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-session-form");
  expect(app.shows("text:New session")).toBe(true);
  expect(app.shows("text:Workstation")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  // Machine menu lists only online machines (Offline-Box is excluded).
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  expect(app.accessibility("id:new-machine:item:0")!.label).toBe("Workstation");
  expect(app.accessibility("id:new-machine:item:1")!.label).toBe("Mac-M4");
  expect(app.shows("id:new-machine:item:2")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-machine:menu"));

  // Typing message without dir keeps Send disabled.
  await app.type("id:composer-input", "Build feature");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  // Recent directory menu for Workstation shows deduplicated /work/pay, /work/sql.
  await app.press("id:new-dir-used");
  await app.waitFor("id:new-dir-used:menu");
  expect(app.accessibility("id:new-dir-used:item:0")!.label).toBe("/work/pay");
  expect(app.accessibility("id:new-dir-used:item:1")!.label).toBe("/work/sql");
  expect(app.shows("id:new-dir-used:item:2")).toBe(false);
  await app.press("id:new-dir-used:item:0");
  await app.waitUntil(() => !app.shows("id:new-dir-used:menu"));
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);

  // Switching to Mac-M4 clears the directory and updates recent dirs to Mac-M4's list.
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  await app.press("id:new-machine:item:1");
  await app.waitUntil(() => !app.shows("id:new-machine:menu"));
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === true);
  await app.press("id:new-dir-used");
  await app.waitFor("id:new-dir-used:menu");
  expect(app.accessibility("id:new-dir-used:item:0")!.label).toBe("/Users/dev/app");
  expect(app.shows("id:new-dir-used:item:1")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-dir-used:menu"));

  // All-offline dip preserves draft owner; falling back to another machine clears the previous machine's dir.
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  await app.press("id:new-machine:item:0");
  await app.waitUntil(() => !app.shows("id:new-machine:menu"));
  await app.type("id:new-dir", "/work/m1-only");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);
  await app.press("id:btn-all-offline");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  await app.press("id:btn-only-m2");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === false);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
});

test("creating a single-agent or Swarm session preserves directory and message whitespace, locks in flight, opens session, and resets draft", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-session-form");

  const dirWithSpace = "/work/custom ";
  await app.type("id:new-dir", dirWithSpace);
  const code = "  fn run() {}\n";
  await app.type("id:composer-input", code);
  await app.press("role:checkbox[Goal]");
  await app.press("id:btn-hold");
  await app.press("id:composer-send");

  // While in flight, machine, dir, recent picker, and composer controls are locked.
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  expect(app.accessibility("id:new-dir-used")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("id:btn-resolve");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: dirWithSpace, agent: "claude", model: "opus", text: code, goal: true } })}`,
    ),
  ).toBe(true);
  expect(app.shows("id:new-session-form")).toBe(false);
  expect(app.shows("text:fn run() {}")).toBe(true);

  // Clicking New resets all fields and allows creating a Swarm session with the default workflow.
  await app.press("id:new-session");
  await app.waitFor("id:new-session-form");
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");
  expect(app.accessibility("role:checkbox[Swarm]")!.checked).toBe("false");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.type("id:new-dir", "/work/swarm");
  await app.press("role:checkbox[Swarm]");
  await app.type("id:composer-input", "Ship swarm");
  await app.press("id:composer-send");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: "/work/swarm", workflow: "ely", text: "Ship swarm", goal: false } })}`,
    ),
  ).toBe(true);
});

test("create errors preserve draft inputs, and a background ACP needs_login error displays the agent verbatim text in Flow", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-session-form");

  await app.type("id:new-dir", "/work/missing");
  await app.type("id:composer-input", "Keep this prompt");
  await app.press("id:btn-fail-not-dir");
  await app.press("id:composer-send");
  await app.waitFor("text:Path is not a directory");
  expect(app.shows("id:new-session-form")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);

  // dir_busy error while held unlocks and displays directory busy message.
  await app.press("id:btn-hold");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  await app.press("id:btn-reject-busy");
  await app.waitFor("text:Directory already has a running session");
  expect(app.accessibility("id:new-machine")!.disabled).toBe(false);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);

  // workflow_not_found shows form-level error without marking dir invalid.
  await app.press("id:btn-fail-workflow");
  await app.press("id:composer-send");
  await app.waitFor("id:new-error");
  expect(app.shows("text:Selected workflow not found")).toBe(true);

  // Background ACP login failure enters the session and shows the agent's verbatim login error in Flow.
  await app.press("id:btn-login-stuck");
  await app.press("id:composer-send");
  await app.waitFor("id:stuck-detail");
  expect(app.shows("text:Authentication required")).toBe(true);
});

test("row title pairs via sharedElement, hides the source title during flight, handles rapid interruption, and Worker back glides back", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:session:m1:s1");
  app.clock!.pause();

  await app.press("id:session:m1:s1");
  await app.waitFor("id:thread-title");
  await app.waitUntil(() => app.shows("text:flying:title:m1:s1:main"));

  // Mid-flight: source row title is hidden (no duplicate fixed+moving copy), target title is visible immediately.
  await app.clock!.runFor(60);
  expect(app.viewStyle("id:title:m1:s1")!.opacity).toBe(0);
  expect(app.accessibility("id:thread-title")!.label).toBe("Refactor payment callback");
  expect(app.viewStyle("id:thread-title")!.opacity).toBe(1);

  // Interrupt mid-flight by selecting s2: s1 source title returns to 1, s2 source hides to 0, then both settle cleanly.
  await app.press("id:session:m1:s2");
  await app.waitUntil(() => app.accessibility("id:thread-title")!.label === "Audit SQL migrations");
  await app.clock!.runFor(50);
  expect(app.viewStyle("id:title:m1:s1")!.opacity).toBe(1);
  expect(app.viewStyle("id:title:m1:s2")!.opacity).toBe(0);
  await app.clock!.runFor(350);
  expect(app.shows("text:flying:none")).toBe(true);
  expect(app.viewStyle("id:title:m1:s2")!.opacity).toBe(1);

  // Clicking a Worker row hides its source title during flight and shows back button; pressing back returns synchronously.
  await app.press("id:worker:m1:s1:reviewer");
  await app.waitFor("id:thread-back");
  await app.waitUntil(() => app.shows("text:flying:title:m1:s1:reviewer"));
  expect(app.viewStyle("id:worker-title:m1:s1:reviewer")!.opacity).toBe(0);
  await app.clock!.runFor(350);
  expect(app.shows("text:flying:none")).toBe(true);
  expect(app.viewStyle("id:worker-title:m1:s1:reviewer")!.opacity).toBe(1);
  expect(app.accessibility("id:thread-title")!.label).toBe("reviewer");
  expect(app.shows("id:composer")).toBe(false);

  await app.press("id:thread-back");
  await app.waitUntil(() => !app.shows("id:thread-back"));
  await app.waitUntil(() => app.shows("text:flying:title-back:m1:s1"));
  await app.clock!.runFor(350);
  expect(app.shows("text:flying:none")).toBe(true);
  expect(app.accessibility("id:thread-title")!.label).toBe("Refactor payment callback");
  expect(app.shows("id:composer")).toBe(true);
});

test("reduced motion switches thread titles with a 150 ms cross-fade without hiding source rows or moving titles", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true });
  await app.waitFor("id:session:m1:s1");
  app.clock!.pause();

  await app.press("id:session:m1:s1");
  await app.waitFor("id:thread-title");
  await app.clock!.runFor(40);
  expect(app.shows("text:flying:none")).toBe(true);
  expect(app.viewStyle("id:title:m1:s1")!.opacity).toBe(1);
  await app.clock!.runFor(140);
  expect(app.viewStyle("id:thread-title")!.opacity).toBe(1);

  await app.press("id:session:m1:s2");
  await app.clock!.runFor(35);
  expect(app.accessibility("id:thread-title")!.label).toBe("Refactor payment callback");
  expect(app.shows("text:flying:none")).toBe(true);
  await app.clock!.runFor(140);
  expect(app.accessibility("id:thread-title")!.label).toBe("Audit SQL migrations");
  expect(app.viewStyle("id:thread-title")!.opacity).toBe(1);
});
