import { expect, open, test, type App } from "nsh/test";
import { openSetup } from "./openSetup";
import { draftPermission, offersPlan } from "./model";
import { answers, askDetail, askDiff, askTitle, asksFrom } from "./Approval";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;

/** The request answers to the keys now: its picked option holds the focus. */
const live = (app: App, option: string) => app.waitUntil(() => app.accessibility(`id:approval-option:${option}`)?.selected === true);

/** Presses a key of the request once it can be: a request just shown takes no answer. */
const tap = async (app: App, what: string) => {
  await app.waitUntil(() => app.enabled(what));
  await app.press(what);
};

test("the permission picker sets a draft's mode and an open session's mode, showing the chosen name", async () => {
  for (const scenario of ["draft", "session"]) {
    const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario } });
    await openSetup(app);
    await app.waitFor("id:composer-permission");
    expect(app.shows("text:Auto")).toBe(true);
    await openSetup(app);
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

test("pending requests show above the input card, step 1/N, answer by the agent's option text staying at the next request, and leave once stop cancels the rest", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "asks" } });
  await app.waitFor("id:approval");
  expect([app.shows("id:composer-card"), app.shows("id:approval-stop")]).toEqual([true, false]);
  expect(app.layout("id:approval")!.y + app.layout("id:approval")!.height).toBeLessThanOrEqual(app.layout("id:composer-card")!.y);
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
  await tap(app, "id:approval-option:l2");
  await app.waitFor("text:chose:a4:l2");
  await app.waitFor("text:3/3");
  expect(app.shows("id:approval-loading")).toBe(true);
  await app.press("id:approval-next");
  await app.waitFor("text:1/3");
  await app.press("id:approval-next");
  await app.waitFor("text:2/3");
  expect(app.shows("text:Tool request")).toBe(true);

  await tap(app, "id:approval-option:blue");
  await app.waitFor("text:chose:a2:blue");
  await app.waitFor("text:2/2");
  expect(app.shows("id:approval-loading")).toBe(true);
  await app.press("id:approval-prev");
  await app.waitFor("text:1/2");
  await tap(app, "id:approval-option:yes");
  await app.waitFor("text:chose:a1:yes");
  expect(app.shows("id:approval-prev")).toBe(false);
  expect(app.shows("id:approval-loading")).toBe(true);

  await app.press("id:composer-stop");
  await app.waitFor("text:stopped");
  expect(app.shows("id:approval")).toBe(false);
});

test("a refused answer stays on its own request: shown there with Core's message, kept when another request is answered", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await tap(app, "id:approval-option:no");
  await app.press("id:approval-next");
  await app.waitFor("text:2/4");
  await app.waitUntil(() => app.enabled("id:approval-option:blue"));
  expect(app.shows("id:approval-error")).toBe(false);
  await tap(app, "id:approval-option:blue");
  await app.waitFor("text:chose:a2:blue");
  await app.press("id:approval-prev");
  await app.waitFor("text:1/3");
  await app.waitFor("id:approval-error");
  expect(app.shows("text:Failed to send response\nno pending permission request")).toBe(true);
});

test("another session's card is answerable while an answer in the first is still on its way", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await tap(app, "id:approval-option:no");
  expect(app.enabled("id:approval-option:yes")).toBe(false);
  await app.press("id:other-session");
  await app.waitUntil(() => app.enabled("id:approval-option:yes"));
  expect(app.enabled("id:composer-stop")).toBe(true);
});

test("T134 T82②: a refused answer that lands after the user moved to another session shows there only on its own session's card", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await app.waitFor("id:approval");
  await tap(app, "id:approval-option:no");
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
  await tap(app, "id:approval-option:no");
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
  expect(log.of("k")).toEqual({ pending: false, failure: "one" });
  await log.track("k", () => Promise.resolve());
  expect(log.of("k")).toEqual({ pending: false, failure: null });
  expect(log.of("other")).toEqual({ pending: false, failure: null });
});

test("an agent whose caps list no plan mode is not offered Plan", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "planless" } });
  await openSetup(app);
  await app.waitFor("id:composer-permission");
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  expect(app.shows("text:Ask")).toBe(true);
  expect(app.shows("text:Plan")).toBe(false);
});

test("full access is offered whatever the agent's modes, in a draft and an open session, and the agent button tells it (T202)", async () => {
  for (const view of [VIEW, { width: 390, height: 844, platform: "ios" } as const]) {
    for (const [scenario, last] of [["draft", 3], ["session", 3], ["planless", 2]] as const) {
      const app = await open("./Approval.fixture.tsx", { ...view, storage: { scenario } });
      await openSetup(app);
      await app.press("id:composer-permission");
      await app.waitFor("id:composer-permission:menu");
      expect(app.count(`id:composer-permission:item:${last + 1}`)).toBe(0);
      await app.press(`id:composer-permission:item:${last}`);
      await app.waitFor("text:permission:full");
      await app.waitUntil(() => !app.shows("id:composer-permission:menu"));
      expect(app.shows("id:composer-permission >> text:Full access")).toBe(true);
      expect(String(app.accessibility("id:composer-setup")!.value)).toContain("Full access");
    }
  }
});

test("in Chinese the agent button and the menu say 完全访问 (T202)", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, locale: "zh-CN", storage: { scenario: "draft" } });
  await openSetup(app);
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  await app.press("id:composer-permission:item:3");
  await app.waitFor("text:permission:full");
  await app.waitUntil(() => !app.shows("id:composer-permission:menu"));
  expect(app.shows("id:composer-permission >> text:完全访问")).toBe(true);
  expect(String(app.accessibility("id:composer-setup")!.value)).toContain("完全访问");
  expect(app.shows("id:composer-setup >> text:Claude Code · opus · 完全访问")).toBe(true);
  expect(app.shows("text:Full access")).toBe(false);
});

test("a draft's Plan, picked before caps load, shows as Auto once caps arrive without a plan mode", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await openSetup(app);
  await app.waitFor("id:composer-permission");
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  await app.press("id:composer-permission:item:2");
  await app.waitFor("text:permission:plan");
  await app.waitUntil(() => app.shows("text:Plan"));
  await app.press("id:give-caps");
  await app.waitUntil(() => !app.shows("text:Plan"));
  await openSetup(app);
  expect(app.shows("id:composer-permission >> text:Auto")).toBe(true);
});

test("a draft with no agent to pick still shows its permission mode on the agent button and lets it change", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await openSetup(app);
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  await app.press("id:composer-permission:item:1");
  await app.waitFor("text:permission:ask");
  await app.keyboard.press("escape");
  await app.press("id:no-agents");
  await app.waitFor("id:composer-setup >> text:No enabled agents · Ask");
  const setup = app.accessibility("id:composer-setup")!;
  expect([setup.disabled, setup.value]).toEqual([false, "No enabled agents, Ask"]);
  await openSetup(app);
  expect(app.accessibility("id:composer-agent")!.disabled).toBe(true);
  await app.press("id:composer-permission");
  await app.waitFor("id:composer-permission:menu");
  await app.press("id:composer-permission:item:0");
  await app.waitFor("text:permission:auto");
  await app.waitFor("id:composer-setup >> text:No enabled agents");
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

test("a request that comes while the user writes leaves the caret, the text and the send key alone, and its number keys rest until the input is left", async () => {
  const app = await open("./Approval.fixture.tsx", { width: 960, height: 640, platform: "windows", storage: { sendKey: "mod-enter" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "hi");
  await app.wait(100);
  await app.host.send("ask");
  await app.waitFor("id:approval");
  await app.wait(300);
  await app.keyboard.press("1");
  expect(app.shows("text:-")).toBe(true);
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => app.texts().some((x) => x.startsWith("sent:hi")));
});

test("T139a T124④: on a landscape phone a refused answer's error scrolls with the request and the keys row keeps its place", async () => {
  const app = await open("./Approval.fixture.tsx", { width: 844, height: 390, platform: "android", storage: { scenario: "refuse-tight" } });
  await app.waitFor("id:approval-keys");
  await tap(app, "id:approval-option:no");
  await app.waitFor("id:approval-error");
  await app.wait(100);
  const body = app.layout("id:approval-body")!;
  const keys = app.layout("id:approval-keys")!;
  const card = app.layout("id:approval")!;
  expect([body.height > 0, keys.clipped, keys.y + keys.height <= card.y + card.height, card.y + card.height <= 390 - 220]).toEqual([true, false, true, true]);
});

test("T166 the keyboard answers a request: the arrows move from the agent's allow option and stop at the ends, Return answers, Escape rejects where the agent offers a rejection", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "asks" } });
  await live(app, "yes");
  for (const key of ["down", "down", "down", "up"]) await app.keyboard.press(key);
  await app.keyboard.press("enter");
  await app.waitFor("text:chose:a1:always");
  await live(app, "blue");
  await app.keyboard.press("enter");
  await app.waitFor("text:chose:a2:blue");
  await live(app, "l1");
  await app.keyboard.press("right");
  await app.keyboard.press("enter");
  await app.waitFor("text:chose:a4:l2");
  const again = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "asks" } });
  await live(again, "yes");
  await again.keyboard.press("escape");
  await again.waitFor("text:chose:a1:no");
  const focused = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "asks" } });
  await live(focused, "yes");
  await focused.keyboard.press("space");
  await focused.waitFor("text:chose:a1:yes");
});

test("T166 the keys rest while an answer is on its way and under a dialog", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  await live(app, "yes");
  await app.keyboard.press("escape");
  await app.waitFor("text:tried:a1:no");
  await app.keyboard.press("down");
  await app.waitFor("id:approval-error");
  await app.wait(600);
  await app.keyboard.press("enter");
  await app.waitFor("text:tried:a1:yes");

  const under = await open("./Approval.fixture.tsx", { ...VIEW, storage: { scenario: "asks" } });
  await under.waitFor("id:approval-option:yes");
  await under.press("id:modal");
  await under.waitFor("id:modal-open");
  await under.keyboard.press("down");
  await under.keyboard.press("escape");
  await under.waitUntil(() => !under.shows("id:modal-open"));
  expect(under.shows("text:-")).toBe(true);
  await live(under, "yes");
  await under.keyboard.press("enter");
  await under.waitFor("text:chose:a1:yes");
});

test("T166 a phone answers by touch: its keys and back button leave the request", async () => {
  const phone = await open("./Approval.fixture.tsx", { width: 390, height: 844, platform: "android", storage: { scenario: "asks" } });
  await phone.waitFor("id:approval-option:yes");
  await phone.keyboard.press("enter");
  await phone.keyboard.press("escape");
  await phone.wait(300);
  expect(phone.shows("id:approval-option:yes")).toBe(true);
});

test("T227: the options stand under what the agent would do, one a row, numbered 1 to 9 in the agent's order, on a desktop and a phone, and a number key picks its option at once", async () => {
  for (const platform of ["windows", "ios"] as const) {
    const app = await open("./Approval.fixture.tsx", { width: platform === "ios" ? 390 : 960, height: 844, platform, storage: { scenario: "asks" } });
    await app.waitFor("id:approval-option:yes");
    const [detail, yes, always, no] = ["approval-tool", "approval-option:yes", "approval-option:always", "approval-option:no"].map((id) => app.layout(`id:${id}`)!);
    expect([platform, detail.y + detail.height <= yes.y, yes.y < always.y, always.y < no.y, yes.x === always.x && always.x === no.x]).toEqual([platform, true, true, true, true]);
    for (const [n, id] of [["1", "yes"], ["2", "always"], ["3", "no"]]) expect([platform, n, app.count(`id:approval-option:${id} >> text:${n}`)]).toEqual([platform, n, 1]);
    if (platform === "ios") continue;
    await live(app, "yes");
    await app.keyboard.press("2");
    await app.waitFor("text:chose:a1:always");
  }
});

test("T227: a request takes the keys from an empty input untouched for a second, not from one just emptied", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.type("id:composer-input", "a");
  await app.clear("id:composer-input");
  await app.host.send("ask");
  await app.waitFor("id:approval-option:yes");
  await app.wait(600);
  await app.keyboard.press("2");
  expect([app.shows("text:-"), app.value("id:composer-input")]).toEqual([true, "2"]);
  await app.clear("id:composer-input");
  await live(app, "yes");
  await app.keyboard.press("3");
  await app.waitFor("text:chose:a1:no");
});

test("T227: for half a second after a request takes the keys, and after each next one does, number keys, Return and Space answer nothing", async () => {
  const app = await open("./Approval.fixture.tsx", { ...VIEW, clock: {} });
  await app.host.send("ask");
  for (const [key, was, then] of [["1", "-", "chose:a1:yes"], ["enter", "chose:a1:yes", "chose:a2:blue"], ["space", "chose:a2:blue", "chose:a4:l1"]]) {
    for (let i = 0; app.shows(`text:${was}`) && i < 40; i++) {
      await app.clock!.runFor(50);
      await app.keyboard.press(key);
    }
    const took = Number(app.texts().find((x) => x.startsWith("took:"))!.slice(5));
    expect([key, app.shows(`text:${then}`), took >= 500, took <= 800]).toEqual([key, true, true, true]);
  }
});

test("T227: a queued message being edited keeps every key from a request, before its field is entered, while it is and once it is left, until an arrow turns to the request", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("queue");
  await app.waitFor("id:queue-edit:q1");
  await app.press("id:queue-edit:q1");
  await app.waitFor("id:queue-input:q1");
  await app.host.send("ask");
  await app.waitFor("id:approval-option:yes");
  await app.wait(600);
  await app.keyboard.press("2");
  expect(app.shows("text:1/4")).toBe(true);
  await app.type("id:queue-input:q1", " ");
  await app.wait(1200);
  await app.keyboard.press("2");
  expect([app.shows("text:1/4"), app.value("id:queue-input:q1")]).toEqual([true, "run it 2"]);
  // Leaving the field is not yet turning to the request, which an arrow is.
  await app.keyboard.press("escape");
  await app.wait(1200);
  await app.keyboard.press("2");
  expect(app.shows("text:1/4")).toBe(true);
  await app.keyboard.press("down");
  await live(app, "yes");
  await app.keyboard.press("2");
  await app.waitFor("text:1/3");
  await app.waitUntil(() => app.count("text:chose:a1:always") === 1);
});

test("T227: a request that takes the place of an input with words in it answers to no key until an arrow turns to it", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("room", 200);
  await app.type("id:composer-input", "words");
  await app.host.send("ask");
  await app.waitFor("id:approval-option:yes");
  expect(app.count("id:composer-input")).toBe(0);
  await app.wait(1800);
  for (const key of ["2", "enter", "space"]) await app.keyboard.press(key);
  expect(app.shows("text:-")).toBe(true);
  await app.keyboard.press("down");
  await app.keyboard.press("2");
  expect(app.shows("text:-")).toBe(true);
  await live(app, "yes");
  await app.keyboard.press("2");
  await app.waitFor("text:chose:a1:always");
  const pressed = await open("./Approval.fixture.tsx", VIEW);
  await pressed.host.send("room", 200);
  await pressed.type("id:composer-input", "words");
  await pressed.host.send("ask");
  await pressed.waitFor("id:approval-option:yes");
  // Escape leaves the input that is not there: it rejects nothing.
  await pressed.keyboard.press("escape");
  await live(pressed, "yes");
  expect(pressed.shows("text:-")).toBe(true);
});

test("T227: under another page a request takes no key and no focus; back at the session it does", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("ask");
  await live(app, "yes");
  await app.host.send("cover", true);
  await app.wait(700);
  for (const key of ["1", "down", "enter", "space", "escape"]) await app.keyboard.press(key);
  expect([app.shows("text:-"), app.accessibility("id:approval-option:yes")?.selected ?? false]).toEqual([true, false]);
  await app.host.send("cover", false);
  await live(app, "yes");
  await app.keyboard.press("enter");
  await app.waitFor("text:chose:a1:yes");
});

test("T227: a request to edit shows its diffs, a removed and an added line marked; one without diffs shows none", () => {
  const edit = { id: "e", title: "Edit a.ts", kind: "edit" as const, content: [{ type: "content", content: { type: "text", text: "why" } }, { type: "diff", path: "a.ts", oldText: "one", newText: "two" }] };
  expect(askDiff(edit)).toEqual({ text: "a.ts\n- one\n+ two", hidden: 0, from: "head" });
  expect(askDiff({ id: "r", title: "Run", kind: "execute" })).toBe(null);
});
