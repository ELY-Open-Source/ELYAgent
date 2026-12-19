import { expect, open, test } from "nsh/test";
import { draftPermission, offersPlan } from "./model";
import { answers, askDetail, askTitle, asksFrom } from "./Approval";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

test("the permission picker sets a draft's mode and an open session's mode, showing the chosen name", async () => {
  for (const scenario of ["draft", "session"]) {
    const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario } });
    await app.waitFor("id:composer-permission");
    expect(app.shows("text:Auto")).toBe(true);
    await app.press("id:composer-permission");
    await app.waitFor("id:composer-permission:menu");
    expect(app.shows("text:Ask")).toBe(true);
    expect(app.shows("text:Plan")).toBe(true);
    await app.press("id:composer-permission:item:2");
    await app.waitFor("text:permission:plan");
    await app.waitUntil(() => !app.shows("id:composer-permission:menu"));
    expect(app.shows("text:Plan")).toBe(true);
  }
});

test("pending requests replace the input card, step 1/N, answer by the agent's option text staying at the next request, and give the input back once stop cancels the rest", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "asks" } });
  await app.waitFor("id:approval");
  expect(app.shows("id:composer-card")).toBe(false);
  expect(app.shows("id:composer-permission")).toBe(false);
  expect(app.shows("text:Needs your response")).toBe(true);
  expect(app.shows("text:1/4")).toBe(true);
  expect(app.shows("text:touch notes.txt")).toBe(true);
  expect(app.shows("text:Always allow")).toBe(true);

  await app.press("id:approval-prev");
  await app.waitFor("text:4/4");
  expect(app.shows("id:approval-loading")).toBe(true);
  expect(app.shows("text:Loading request details")).toBe(true);
  await app.press("id:approval-prev");
  await app.waitFor("text:3/4");
  expect(app.shows("id:approval-tool")).toBe(true);
  expect(app.shows('text:{\n  "command": "rm -rf build && cargo build --release --target x86_64-pc-windows-msvc",\n  "cwd": "/repo/app"\n}')).toBe(true);
  expect(app.shows("text:Yes, and don't ask again for rm -rf build in this folder for the rest of this conversation")).toBe(true);
  expect(app.shows("id:approval-body")).toBe(true);
  await app.press("id:approval-option:l2");
  await app.waitFor("text:chose:a4:l2");
  await app.waitFor("text:3/3");
  expect(app.shows("id:approval-loading")).toBe(true);
  await app.press("id:approval-next");
  await app.waitFor("text:1/3");
  await app.press("id:approval-next");
  await app.waitFor("text:2/3");
  expect(app.shows("text:Tool request")).toBe(true);

  await app.press("id:approval-option:blue");
  await app.waitFor("text:chose:a2:blue");
  await app.waitFor("text:2/2");
  expect(app.shows("id:approval-loading")).toBe(true);
  await app.press("id:approval-prev");
  await app.waitFor("text:1/2");
  await app.press("id:approval-option:yes");
  await app.waitFor("text:chose:a1:yes");
  expect(app.shows("id:approval-prev")).toBe(false);
  expect(app.shows("id:approval-loading")).toBe(true);

  await app.press("id:approval-stop");
  await app.waitFor("text:stopped");
  await app.waitFor("id:composer-card");
  expect(app.shows("id:approval")).toBe(false);
});

test("a refused answer stays on its own request: shown there with Core's message, kept when another request is answered", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await app.press("id:approval-option:no");
  await app.press("id:approval-next");
  await app.waitFor("text:2/4");
  await app.waitUntil(() => app.enabled("id:approval-option:blue"));
  expect(app.shows("id:approval-error")).toBe(false);
  await app.press("id:approval-option:blue");
  await app.waitFor("text:chose:a2:blue");
  await app.press("id:approval-prev");
  await app.waitFor("text:1/3");
  await app.waitFor("id:approval-error");
  expect(app.shows("text:Failed to send response\nno pending permission request")).toBe(true);
});

test("another session's card is answerable while an answer in the first is still on its way", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await app.press("id:approval-option:no");
  expect(app.enabled("id:approval-option:yes")).toBe(false);
  await app.press("id:other-session");
  await app.waitUntil(() => app.enabled("id:approval-option:yes"));
  expect(app.enabled("id:approval-stop")).toBe(true);
});

test("T134 T82②: a refused answer that lands after the user moved to another session shows there only on its own session's card", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await app.press("id:approval-option:no");
  await app.press("id:other-session");
  await app.wait(1800);
  expect(app.shows("id:approval-error")).toBe(false);
  await app.press("id:first-session");
  await app.waitFor("id:approval-error");
  expect(app.shows("text:Failed to send response\nno pending permission request")).toBe(true);
});

test("T134 T82③: an answer on its way keeps the card's choices off after the user moves to another session and back", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await app.press("id:approval-option:no");
  await app.press("id:other-session");
  await app.press("id:first-session");
  await app.waitFor("id:approval-option:no");
  expect(app.enabled("id:approval-option:no")).toBe(false);
  await app.waitUntil(() => app.enabled("id:approval-option:no"));
  expect(app.shows("id:approval-error")).toBe(true);
});

test("T134 T82④: answers sends one answer per key at a time and keeps only the last one's failure", async () => {
  const log = answers();
  let fail!: (e: Error) => void;
  const first = log.track("k", () => new Promise((_, no) => (fail = no)));
  expect(log.of("k")).toEqual({ pending: true, failure: null });
  let second = "";
  await log.track("k", () => Promise.resolve()).catch((e) => (second = String(e)));
  expect(second.includes("already on its way")).toBe(true);
  fail(new Error("one"));
  await first.catch(() => {});
  expect(log.of("k")).toEqual({ pending: false, failure: "Error: one" });
  await log.track("k", () => Promise.resolve());
  expect(log.of("k")).toEqual({ pending: false, failure: null });
  expect(log.of("other")).toEqual({ pending: false, failure: null });
});

test("an agent whose caps list no plan mode is not offered Plan", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "planless" } });
  await app.waitFor("id:composer-permission");
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  expect(app.shows("text:Ask")).toBe(true);
  expect(app.shows("text:Plan")).toBe(false);
});

test("a draft's Plan, picked before caps load, shows as Auto once caps arrive without a plan mode", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-permission");
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  await app.press("id:composer-permission:item:2");
  await app.waitFor("text:permission:plan");
  await app.waitUntil(() => app.shows("text:Plan"));
  await app.press("id:give-caps");
  await app.waitUntil(() => !app.shows("text:Plan"));
  expect(app.shows("text:Auto")).toBe(true);
});

test("askDetail shows the input exactly: a string as it is, arrays kept apart, every field kept; askTitle keeps a question whole", () => {
  expect(askDetail({ id: "q", input: "Which branch?" })?.text).toBe("Which branch?");
  const one = askDetail({ id: "a", kind: "execute", input: { command: ["git", "add", "draft notes"], cwd: "/repo" } })!.text;
  const two = askDetail({ id: "b", kind: "execute", input: { command: ["git", "add", "draft", "notes"], cwd: "/repo" } })!.text;
  expect(one === two).toBe(false);
  expect(one.includes('"cwd": "/repo"')).toBe(true);
  expect(askDetail({ id: "t", title: "Read" })).toBe(null);
  expect(askTitle({ id: "t", kind: "execute", input: { command: "touch notes.txt" } }, "Tool request")).toBe("Tool request");
  expect(askTitle({ id: "q", title: "Which color?\nPick one for the theme." }, "Tool request")).toBe("Which color?\nPick one for the theme.");
});

test("a draft offers Plan only where the main agent's caps allow it", () => {
  const caps = (modes: string[]) => ({ resume: false, fork: false, image: false, resource: false, modes: modes.map((id) => ({ id, name: id })), auth: [] });
  expect(offersPlan(undefined)).toBe(true);
  expect(draftPermission("plan", caps(["default", "plan"]))).toBe("plan");
  expect(draftPermission("plan", caps(["default"]))).toBe("auto");
  expect(draftPermission("plan", null)).toBe("plan");
  expect(draftPermission("ask", caps([]))).toBe("ask");
});

test("asksFrom keeps Core's order, takes each unanswered request event, and leaves unread ones loading", () => {
  const tool = { id: "t", title: "touch a", kind: "execute" as const };
  const asks = asksFrom(["b", "a", "c"], [
    { seq: 1, at: 0, type: "permission", id: "a", tool, options: [{ id: "y", name: "Yes", kind: "allow_once" }] },
    { seq: 2, at: 0, type: "permission", id: "b" },
    { seq: 3, at: 0, type: "permission", id: "a", outcome: { chosen: "y" } },
  ]);
  expect(asks).toEqual([
    { id: "b", request: { tool: null, options: [] } },
    { id: "a", request: { tool, options: [{ id: "y", name: "Yes", kind: "allow_once" }] } },
    { id: "c", request: null },
  ]);
});

test("with Ctrl+Return set, a request that replaces the focused input card leaves no binding: Ctrl+Return sends nothing (T127)", async () => {
  const app = await open("./Approval.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { sendKey: "mod-enter" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "hi");
  await app.host.send("ask");
  await app.waitUntil(() => !app.shows("id:composer-input"));
  await app.keyboard.press("mod+enter");
  expect(app.shows("text:-")).toBe(true);
});

test("T139a T124④: on a landscape phone a refused answer's error scrolls with the request and the keys row keeps its place", async () => {
  const app = await open("./Approval.fixture.tsx", { width: 844, height: 390, platform: "android", storage: { scenario: "refuse-tight" } });
  await app.waitFor("id:approval-keys");
  await app.press("id:approval-option:no");
  await app.waitFor("id:approval-error");
  await app.wait(100);
  const body = app.layout("id:approval-body")!;
  const keys = app.layout("id:approval-keys")!;
  const card = app.layout("id:approval")!;
  expect([body.height > 0, keys.clipped, keys.y + keys.height <= card.y + card.height, card.y + card.height <= 390 - 220]).toEqual([true, false, true, true]);
});
