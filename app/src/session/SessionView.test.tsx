import { expect, open, test, type App } from "nsh/test";
import { openSetup } from "../composer/openSetup";
import { FADE } from "../ui/motion";

const VIEW = { width: 1120, height: 720, platform: "windows" } as const;

const folder = (app: Awaited<ReturnType<typeof open>>) => app.accessibility("id:new-dir")!.value;
const title = (app: Awaited<ReturnType<typeof open>>) => app.accessibility("id:new-dir:title")?.label;

/** Opens the folder menu and turns it into the browser at the home folder, the overlay's root holding exactly the panel's box. */
async function browse(app: Awaited<ReturnType<typeof open>>, browseIndex: number) {
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  await app.press(`id:new-dir:item:${browseIndex}`);
  await app.waitUntil(() => title(app) === "dev");
  await app.waitUntil(() => !app.shows("id:new-dir:item:0"));
  expect(app.layout("id:new-dir:frame")).toEqual(app.layout("id:new-dir:panel"));
}

test("new session lists online machines, starts in the machine's most recent folder, offers its used folders, and refills the folder on machine switch", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  expect(app.accessibility("id:thread-title")!.label).toBe("New session");
  expect(app.shows("id:new-machine >> text:Workstation")).toBe(true);
  expect(folder(app)).toBe("pay");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  // Machine menu lists only online machines (Offline-Box is excluded).
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  expect(app.accessibility("id:new-machine:item:0")!.label).toBe("Workstation");
  expect(app.accessibility("id:new-machine:item:1")!.label).toBe("Mac-M4");
  expect(app.accessibility("id:new-machine:item:2")!.label).toBe("Linux-Box");
  expect(app.shows("id:new-machine:item:3")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-machine:menu"));

  // The default folder lets a typed message go out.
  await app.type("id:composer-input", "Build feature");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);

  // The folder menu lists Workstation's used folders once each, then the browser entry.
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  expect(app.accessibility("id:new-dir")!.expanded).toBe(true);
  expect(app.accessibility("id:new-dir:item:0")!.label).toBe("pay");
  expect(app.accessibility("id:new-dir:item:1")!.label).toBe("sql");
  expect(app.accessibility("id:new-dir:item:2")!.label).toBe("Choose folder…");
  expect(app.shows("id:new-dir:item:3")).toBe(false);
  await app.press("id:new-dir:item:1");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("sql");

  // Switching to Mac-M4 takes Mac-M4's most recent folder.
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  await app.press("id:new-machine:item:1");
  await app.waitUntil(() => !app.shows("id:new-machine:menu"));
  await app.waitUntil(() => folder(app) === "app");

  // A machine without sessions has no folder, so Send waits; its button opens straight into the browser.
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  await app.press("id:new-machine:item:2");
  await app.waitUntil(() => !app.shows("id:new-machine:menu"));
  await app.waitUntil(() => folder(app) === "Choose folder");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);
  await app.press("id:new-dir");
  await app.waitUntil(() => title(app) === "dev");
  expect(app.shows("id:new-dir:item:0")).toBe(false);
  expect(app.shows("text:dirs:m3:home")).toBe(true);
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("dev");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);

  // All-offline dip keeps the draft's machine; falling back to another machine takes that machine's recent folder.
  await app.press("id:btn-all-offline");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  expect(app.accessibility("id:new-dir")!.disabled).toBe(true);
  await app.press("id:btn-only-m2");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === false);
  await app.waitUntil(() => folder(app) === "app");
});

test("creating a single-agent or Swarm session sends the chosen folder and the message verbatim, locks in flight, and New starts in the open session's folder", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");

  await browse(app, 2);
  await app.press("id:new-dir:row:app");
  await app.waitUntil(() => title(app) === "app");
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  const code = "  fn run() {}\n";
  await app.type("id:composer-input", code);
  await app.press("role:checkbox[Goal]");
  await app.press("id:btn-hold");
  await app.press("id:composer-send");

  // While in flight, machine, folder and composer controls are locked.
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  expect(app.accessibility("id:new-dir")!.disabled).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("id:btn-resolve");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: "C:\\Users\\dev\\app", agent: "claude", model: "opus", text: code, goal: true } })}`,
    ),
  ).toBe(true);
  expect(app.shows("id:new-dir")).toBe(false);
  expect(app.accessibility("id:thread-title")!.label).toBe("fn run() {}");
  expect(app.accessibility("id:thread-folder")!.label).toBe("app");

  // New resets the fields, keeps the open session's machine and folder, and sends a Swarm session with the default workflow and the chosen main agent.
  await app.press("id:session:m1:s2");
  await app.waitUntil(() => app.accessibility("id:thread-title")?.label === "Audit SQL migrations");
  await app.press("id:new-session");
  await app.waitFor("id:new-dir");
  expect(folder(app)).toBe("sql");
  expect(app.accessibility("role:checkbox[Goal]")!.checked).toBe("false");
  expect(app.accessibility("role:checkbox[Swarm]")!.checked).toBe("false");
  expect(app.accessibility("id:composer-send")!.disabled).toBe(true);

  await app.press("role:checkbox[Swarm]");
  await app.type("id:composer-input", "Ship swarm");
  await app.press("id:composer-send");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: "/work/sql", agent: "claude", model: "opus", text: "Ship swarm", goal: false, workflow: "ely" } })}`,
    ),
  ).toBe(true);

  // A session on another machine carries its machine into the new draft.
  await app.press("id:session:m2:s4");
  await app.waitUntil(() => app.accessibility("id:thread-title")?.label === "Build iOS archive");
  await app.press("id:new-session");
  await app.waitFor("id:new-dir");
  expect(app.shows("id:new-machine >> text:Mac-M4")).toBe(true);
  expect(folder(app)).toBe("app");
});

test("a create error keeps the draft and shows over the input card until a new folder or the next send, one at a time, and a background ACP needs_login error displays the agent verbatim text in Flow", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");

  await app.type("id:composer-input", "Keep this prompt");
  await app.press("id:btn-fail-not-dir");
  await app.press("id:composer-send");
  await app.waitFor("id:composer-error");
  expect(app.shows("text:Folder not found or not a folder")).toBe(true);
  expect(app.accessibility("id:composer-error")!.role).toBe("alert");
  const error = app.layout("id:composer-error")!;
  expect(error.y + error.height).toBeLessThanOrEqual(app.layout("id:composer-card")!.y);
  expect(app.shows("id:new-dir")).toBe(true);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);

  // Choosing a folder clears the error.
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  await app.press("id:new-dir:item:1");
  await app.waitUntil(() => !app.shows("id:composer-error"));
  expect(folder(app)).toBe("sql");

  // dir_busy error while held unlocks and shows the folder busy message.
  await app.press("id:btn-hold");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  await app.press("id:btn-reject-busy");
  await app.waitFor("text:Folder already has a running session");
  expect(app.accessibility("id:new-machine")!.disabled).toBe(false);
  expect(app.accessibility("id:composer-send")!.disabled).toBe(false);

  // The next send clears it while on the way: held, no error shows; workflow_not_found then takes its place.
  await app.press("id:btn-hold");
  await app.press("id:composer-send");
  await app.waitUntil(() => !app.shows("id:composer-error"));
  await app.press("id:btn-fail-workflow");
  await app.press("id:btn-resolve");
  await app.waitFor("text:Selected workflow not found");
  expect(app.count("id:composer-error")).toBe(1);
  expect(app.shows("text:Folder already has a running session")).toBe(false);

  // Background ACP login failure enters the session and shows the agent's verbatim login error in Flow.
  await app.press("id:btn-login-stuck");
  await app.press("id:composer-send");
  await app.waitFor("id:stuck-detail");
  expect(app.shows("text:Authentication required")).toBe(true);
});

test("a create on the way when its machine drops out lands on neither the draft nor the screen once the draft moves to another machine", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.type("id:composer-input", "Keep this prompt");

  // Workstation drops out while its create is held: the draft moves to Mac-M4's folder, and Workstation's busy folder does not show there.
  await app.press("id:btn-hold");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  await app.press("id:btn-only-m2");
  await app.waitUntil(() => folder(app) === "app");
  expect(app.accessibility("id:new-machine")!.disabled).toBe(false);
  await app.press("id:btn-reject-busy");
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);
  expect(app.shows("id:composer-error")).toBe(false);
  expect(app.shows("id:new-machine >> text:Mac-M4")).toBe(true);

  // Mac-M4 drops out while its create is held: the session it makes neither resets Workstation's draft nor takes the user away.
  await app.press("id:btn-hold");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.accessibility("id:new-machine")!.disabled === true);
  await app.host.send("only", "m1");
  await app.waitUntil(() => folder(app) === "pay");
  await app.press("id:btn-resolve");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith(`created:{"machine":"m2"`)));
  await app.waitUntil(() => app.accessibility("id:composer-send")!.disabled === false);
  expect(app.shows("text:Keep this prompt")).toBe(true);
  expect(app.accessibility("id:thread-title")!.label).toBe("New session");
  expect(app.shows("id:new-machine >> text:Workstation")).toBe(true);
  expect(folder(app)).toBe("pay");
});

test("a Worker's latest reply shows two clicks after the app opens: its session, then the Worker", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:session:m1:s1");
  expect(app.shows("id:worker:m1:s1:reviewer")).toBe(false);
  expect(app.shows("text:Two retries lack a timeout.")).toBe(false);
  await app.press("id:session:m1:s1");
  await app.waitFor("id:worker:m1:s1:reviewer");
  await app.press("id:worker:m1:s1:reviewer");
  await app.waitFor("text:Two retries lack a timeout.");
  expect(app.accessibility("id:thread-title")!.label).toBe("reviewer");
});

test("the header reads folder / title, a draft's New session and a Worker's back key; the conversation and the input card share one centered column with Send at the row's end", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, width: 1200 });
  await app.waitFor("id:new-dir");
  expect(app.accessibility("id:thread-title")!.label).toBe("New session");
  expect(app.shows("id:thread-folder")).toBe(false);
  const column = app.layout("id:thread")!;
  const card = app.layout("id:composer-card")!;
  expect(card.width).toBe(820);
  expect(card.x - column.x).toBe((column.width - card.width) / 2);
  const send = app.layout("id:composer-send")!;
  expect(card.x + card.width - (send.x + send.width)).toBe(1 + 12);
  expect(send.y + send.height).toBeLessThanOrEqual(card.y + card.height);

  // Created, its folder comes before its title, and its blocks take the card's width.
  await app.type("id:composer-input", "Lay out");
  await app.press("id:btn-login-stuck");
  await app.press("id:composer-send");
  await app.waitFor("id:stuck-detail");
  expect(app.accessibility("id:thread-title")!.label).toBe("Lay out");
  expect(app.accessibility("id:thread-folder")!.label).toBe("pay");
  expect(app.layout("id:thread-folder")!.x).toBeLessThan(app.layout("id:thread-title")!.x);
  const block = app.layout("id:block:user:1")!;
  expect(block.x).toBe(card.x);
  expect(block.width).toBe(card.width);
  const stuck = app.layout("id:stuck")!;
  expect(stuck.x).toBe(card.x);
  expect(stuck.width).toBe(card.width);

  // A Worker thread shows the way back to its session instead of a folder.
  await app.press("id:session:m1:s1");
  await app.waitUntil(() => app.accessibility("id:thread-title")?.label === "Refactor payment callback");
  expect(app.accessibility("id:thread-folder")!.label).toBe("pay");
  await app.press("id:worker:m1:s1:reviewer");
  await app.waitFor("id:thread-back");
  expect(app.shows("id:thread-folder")).toBe(false);
});

test("a 1440 pt window keeps the row under a new session's input on one line, with an unset level left out of the agent button", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, width: 1440 });
  await app.waitFor("id:new-dir");
  await app.host.send("rename", "Workstation of the platform team in the east building");
  await app.host.send("dir", "/work/customer-portal-redesign-2026-migration-staging");
  await app.waitFor("id:new-dir >> text:customer-portal-redesign-2026-migration-staging");
  const line = app.layout("id:new-machine")!.y;
  for (const id of ["new-dir", "composer-goal", "composer-swarm"]) expect([id, app.layout(`id:${id}`)!.y, app.layout(`id:${id}`)!.clipped]).toEqual([id, line, false]);
  expect(app.shows("id:composer-setup >> text:Claude Code · opus")).toBe(true);
  expect(app.layout("id:composer-setup")!.y).toBeGreaterThanOrEqual(app.layout("id:composer-card")!.y + app.layout("id:composer-card")!.height);
});

test("in the narrowest and a short window the row under the input wraps a line at a time instead of covering Send, menus and the folder browser grow from their button, take the roomier side and follow the button to another line, and a long folder name ends in an ellipsis", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, width: 720, height: 500 });
  await app.waitFor("id:new-dir");
  const card = app.layout("id:composer-card")!;
  const send = app.layout("id:composer-send")!;
  for (const id of ["new-machine", "new-dir", "composer-setup", "composer-goal", "composer-swarm"]) {
    const control = app.layout(`id:${id}`)!;
    expect(control.clipped).toBe(false);
    expect(control.height).toBe(32);
    expect(control.x + control.width).toBeLessThanOrEqual(send.x);
  }
  const last = app.layout("id:composer-swarm")!;
  expect(last.y).toBeGreaterThan(app.layout("id:new-machine")!.y);
  const wrapped = ["composer-setup", "composer-goal", "composer-swarm"].map((id) => app.layout(`id:${id}`)!).find((c) => c.y > app.layout("id:new-machine")!.y)!;
  expect(wrapped.x).toBe(app.layout("id:new-machine")!.x);
  expect(send.y + send.height / 2).toBe(last.y + last.height / 2);
  expect(card.x + card.width - (send.x + send.width)).toBe(1 + 12);

  // Behind a machine name as wide as a button gets, the folder browser grows from the folder button's right edge at full width; a long parent's name leaves room for the title and Open.
  await app.host.send("rename", "Workstation of the platform team in the east building");
  await app.waitUntil(() => app.layout("id:new-machine")!.width === 240);
  await browse(app, 2);
  const button = app.layout("id:new-dir")!;
  expect(button.y).toBe(app.layout("id:new-machine")!.y);
  const panel = app.layout("id:new-dir:panel")!;
  expect(Math.abs(panel.x + panel.width - (button.x + button.width))).toBeLessThan(1);
  expect(panel.width).toBe(360);
  expect(panel.x).toBeGreaterThanOrEqual(12);
  await app.press("id:new-dir:row:customer-portal-redesign-2026-migration-staging");
  await app.waitUntil(() => title(app) === "customer-portal-redesign-2026-migration-staging");
  await app.press("id:new-dir:row:src");
  await app.waitUntil(() => title(app) === "src");
  await app.waitFor("id:new-dir:open");
  const opener = app.layout("id:new-dir:open")!;
  expect(opener.clipped).toBe(false);
  expect(opener.x + opener.width).toBeLessThanOrEqual(panel.x + panel.width - 1 - 8);
  expect(app.layout("id:new-dir:title")!.width).toBeGreaterThanOrEqual(80);
  expect(app.layout("id:new-dir:back")!.width).toBeLessThanOrEqual(128);
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "customer-portal-redesign-2026-migration-staging");
  await app.waitFor("id:new-dir:open");
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  await app.host.send("rename", "Workstation");
  const dir = app.layout("id:new-dir")!;
  expect(dir.width).toBe(240);
  const after = app.layout("id:composer-send")!;
  expect(dir.x + dir.width).toBeLessThanOrEqual(after.x);
  const end = app.layout("id:composer-swarm")!;
  expect(after.y + after.height / 2).toBe(end.y + end.height / 2);

  // The agent panel follows its button back to the first line and grows from the button's right edge there.
  const below = app.layout("id:composer-setup")!;
  expect(below.y).toBeGreaterThan(app.layout("id:new-machine")!.y);
  await openSetup(app);
  const menu = app.layout("id:composer-setup:panel")!;
  expect(Math.abs(menu.x - below.x)).toBeLessThan(1);
  await app.host.send("rename", "WS");
  await app.host.send("dir", "/work/pay");
  await app.waitUntil(() => app.layout("id:composer-setup")!.y === app.layout("id:new-machine")!.y);
  await app.waitUntil(() => {
    const moved = app.layout("id:composer-setup:panel")!;
    const agent = app.layout("id:composer-setup")!;
    return Math.abs(moved.x + moved.width - (agent.x + agent.width)) < 1;
  });
  expect(app.layout("id:composer-setup:panel")!.x).toBeGreaterThanOrEqual(12);
});

test("New puts the caret in the draft's input, from a session or a Worker thread; opening the app or a thread leaves the input alone", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.keyboard.press("h");
  expect(app.value("id:composer-input")).toBe("");

  await app.press("id:session:m1:s1");
  await app.waitUntil(() => app.accessibility("id:thread-title")?.label === "Refactor payment callback");
  await app.keyboard.press("h");
  expect(app.value("id:composer-input")).toBe("");

  await app.press("id:new-session");
  await app.waitFor("id:new-dir");
  await app.keyboard.press("h");
  await app.keyboard.press("i");
  expect(app.value("id:composer-input")).toBe("hi");

  // A Worker thread has no input: New puts the caret in it once it is back.
  await app.press("id:session:m1:s1");
  await app.press("id:worker:m1:s1:reviewer");
  await app.waitFor("id:thread-back");
  expect(app.shows("id:composer-input")).toBe(false);
  await app.press("id:new-session");
  await app.waitFor("id:new-dir");
  await app.keyboard.press("o");
  await app.keyboard.press("k");
  expect(app.value("id:composer-input")).toBe("ok");
});

test("the folder browser goes into and out of folders, lists drives, explains empty, unreadable, oversized and missing folders, and opens the folder it shows", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await browse(app, 2);
  expect(app.shows("text:dirs:m1:home")).toBe(true);
  expect(app.accessibility("id:new-dir:back")!.label).toBe("Parent folder");
  expect(app.shows("text:Users")).toBe(true);
  expect(app.shows("id:new-dir:row:locked")).toBe(true);
  expect(app.shows("id:new-dir:open")).toBe(true);
  expect(app.spanStyle("text:Users").lineHeight).toBe(16);
  expect(app.spanStyle("id:new-dir:title >> text:dev").lineHeight).toBe(20);

  // An empty folder says so; the back key returns to its parent.
  await app.press("id:new-dir:row:empty");
  await app.waitFor("id:new-dir:empty");
  expect(title(app)).toBe("empty");
  expect(app.shows("text:No subfolders")).toBe(true);
  expect(app.spanStyle("text:No subfolders").lineHeight).toBe(16);
  await app.press("id:new-dir:back");
  await app.waitFor("id:new-dir:row:empty");
  expect(title(app)).toBe("dev");

  // An unreadable folder cannot be opened and keeps its back key; an oversized one can be opened.
  await app.press("id:new-dir:row:locked");
  await app.waitFor("text:Cannot read this folder");
  expect(title(app)).toBe("locked");
  expect(app.accessibility("id:new-dir:error")!.role).toBe("alert");
  expect(app.shows("id:new-dir:open")).toBe(false);
  await app.press("id:new-dir:back");
  await app.waitFor("id:new-dir:row:big");
  await app.press("id:new-dir:row:big");
  await app.waitFor("text:Too many subfolders to list");
  expect(app.shows("id:new-dir:open")).toBe(true);
  await app.press("id:new-dir:back");
  await app.waitFor("id:new-dir:row:big");

  // Up into an oversized parent keeps its Open and back key; past the drive root are the drives, which have no parent and cannot be opened.
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "Users");
  await app.waitFor("text:Too many subfolders to list");
  expect(app.shows("id:new-dir:open")).toBe(true);
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "C:");
  await app.waitFor("id:new-dir:row:Users");
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "Drives");
  await app.waitFor("id:new-dir:row:D:");
  expect(app.shows("id:new-dir:open")).toBe(false);
  expect(app.shows("id:new-dir:back")).toBe(false);

  // Down from a drive; a folder that is gone cannot be opened, the drive can.
  await app.press("id:new-dir:row:D:");
  await app.waitFor("id:new-dir:row:gone");
  await app.press("id:new-dir:row:gone");
  await app.waitFor("text:Folder not found or not a folder");
  expect(app.shows("id:new-dir:open")).toBe(false);
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "D:");
  await app.waitFor("id:new-dir:row:gone");
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("D:");
});

test("the folder browser shows Open only once a folder's listing is in, so a folder cannot be chosen before it says it is unreadable", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.press("id:btn-hold-locked");
  await browse(app, 2);
  await app.press("id:new-dir:row:locked");
  await app.waitUntil(() => title(app) === "locked");
  await app.waitFor("id:new-dir:loading");
  expect(app.shows("id:new-dir:open")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  await app.press("id:btn-release-dirs");
  expect(folder(app)).toBe("pay");
});

test("the folder browser shows a folder's earlier rows at once on a new visit, but offers Open only once this visit's listing is in", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, host: {} });
  await app.waitFor("id:new-dir");
  await browse(app, 2);
  await app.press("id:new-dir:row:app");
  await app.waitFor("id:new-dir:open");
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "dev");

  // app turns unreadable: its earlier rows show without Open while the listing is on the way, then give way to the error.
  await app.host.send("unreadable", "C:\\Users\\dev\\app");
  await app.host.send("hold-dirs");
  await app.press("id:new-dir:row:app");
  await app.waitUntil(() => title(app) === "app");
  await app.waitFor("id:new-dir:row:src");
  expect(app.shows("id:new-dir:open")).toBe(false);
  await app.host.send("release-dirs");
  await app.waitFor("text:Cannot read this folder");
  expect(app.shows("id:new-dir:row:src")).toBe(false);
  expect(app.shows("id:new-dir:open")).toBe(false);

  // Back in dev, its earlier rows show at once and Open comes with dev's new listing.
  await app.host.send("hold-dirs");
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "dev");
  await app.waitFor("id:new-dir:row:app");
  expect(app.shows("id:new-dir:open")).toBe(false);
  await app.host.send("release-dirs");
  await app.waitFor("id:new-dir:open");
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("dev");
});

test("the folder browser forgets a folder's earlier rows once its listing fails", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, host: {} });
  await app.waitFor("id:new-dir");
  await browse(app, 2);
  await app.press("id:new-dir:row:app");
  await app.waitFor("id:new-dir:row:src");
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "dev");

  // app is gone: the error replaces its earlier rows, and the next visit waits for the listing instead of showing them again.
  await app.host.send("gone", "C:\\Users\\dev\\app");
  await app.press("id:new-dir:row:app");
  await app.waitFor("text:Folder not found or not a folder");
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "dev");
  await app.host.send("hold-dirs");
  await app.press("id:new-dir:row:app");
  await app.waitUntil(() => title(app) === "app");
  await app.waitFor("id:new-dir:loading");
  expect(app.shows("id:new-dir:row:src")).toBe(false);
  await app.host.send("release-dirs");
  await app.waitFor("text:Folder not found or not a folder");
  expect(app.shows("id:new-dir:open")).toBe(false);
});

test("the folder browser belongs to its machine: it closes when the machine drops out, drops that machine's late listing, and keeps a backslash in a Unix folder name", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.press("id:btn-hold-dirs");
  await app.press("id:btn-offline-on-list");
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  await app.press("id:new-dir:item:2");

  // Workstation goes offline while its home folder is on the way: the browser closes and the draft moves to Mac-M4's folder.
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(app.shows("text:dirs:m1:home")).toBe(true);
  await app.waitUntil(() => folder(app) === "app");

  // Workstation's late listing changes nothing; Mac-M4's own folders show next.
  await app.press("id:btn-release-dirs");
  expect(folder(app)).toBe("app");
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  expect(app.accessibility("id:new-dir:item:0")!.label).toBe("app");
  expect(app.shows("id:new-dir:title")).toBe(false);
  await app.press("id:new-dir:item:1");
  await app.waitUntil(() => title(app) === "dev");
  expect(app.shows("text:dirs:m2:home")).toBe(true);
  await app.press("id:new-dir:row:a\\b");
  await app.waitUntil(() => title(app) === "a\\b");
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("a\\b");
});

test("the folder browser keeps a folder's name, back key and Open when it has too many subfolders to list, and its back key when it cannot be read", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.press("id:new-machine");
  await app.waitFor("id:new-machine:menu");
  await app.press("id:new-machine:item:2");
  await app.waitUntil(() => folder(app) === "Choose folder");

  // Linux-Box's home folder lists no subfolders as there are too many, yet has its name, its parent and Open.
  await app.press("id:new-dir");
  await app.waitUntil(() => title(app) === "dev");
  await app.waitFor("text:Too many subfolders to list");
  expect(app.shows("id:new-dir:open")).toBe(true);

  // Its parent cannot be read: no Open, and the way up stays.
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "home");
  await app.waitFor("text:Cannot read this folder");
  expect(app.shows("id:new-dir:open")).toBe(false);
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "/");
  await app.waitFor("id:new-dir:row:home");
  expect(app.shows("id:new-dir:back")).toBe(false);
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("/");
});

test("the folder browser works from the keyboard: arrows move through rows, Enter goes in, focus lands on the title, Escape closes back to the button", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  await app.keyboard.press("end");
  await app.keyboard.press("enter");
  await app.waitUntil(() => title(app) === "dev");
  await app.waitUntil(() => !app.shows("id:new-dir:item:0"));

  // From the title: down, down, up lands on the first row; Enter goes into it.
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("up");
  await app.keyboard.press("enter");
  await app.waitUntil(() => title(app) === "app");

  // Focus is on the new title, so Tab reaches Open next.
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("app");

  // Focus is back on the button: Enter reopens the menu at the chosen folder and Escape closes it.
  await app.keyboard.press("enter");
  await app.waitFor("id:new-dir:panel");
  expect(app.accessibility("id:new-dir:item:0")!.label).toBe("pay");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  await app.keyboard.press("enter");
  await app.waitFor("id:new-dir:panel");
});

test("Escape closes the innermost open thing first: the folder menu, then the sidebar search", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  await app.press("id:search");
  await app.type("id:search-input", "retry");
  await app.waitUntil(() => !app.shows("text:Audit SQL migrations"));
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(app.shows("id:search-input")).toBe(true);
  expect(app.shows("text:Audit SQL migrations")).toBe(false);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:search-input"));
  await app.waitFor("text:Audit SQL migrations");
});

test("the folder browser waits for a slow listing, drops a listing that arrives after closing, and stays on its button in a short window", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, height: 400 });
  await app.waitFor("id:new-dir");
  await app.press("id:btn-hold-dirs");
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  await app.press("id:new-dir:item:2");
  await app.waitFor("id:new-dir:loading");
  expect(app.shows("id:new-dir:row:app")).toBe(false);

  // A reply after closing does not reach the next opening.
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  await app.press("id:btn-release-dirs");
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:panel");
  expect(app.shows("id:new-dir:item:0")).toBe(true);
  expect(app.shows("id:new-dir:title")).toBe(false);
  expect(app.layout("id:new-dir:frame")).toEqual(app.layout("id:new-dir:panel"));

  await app.press("id:new-dir:item:2");
  await app.waitFor("id:new-dir:row:app");
  await app.waitUntil(() => !app.shows("id:new-dir:item:0"));
  // The panel keeps its bottom edge on the button and shrinks to the room above instead of sliding down.
  const panel = app.layout("id:new-dir:panel")!;
  const button = app.layout("id:new-dir")!;
  expect(Math.abs(panel.y + panel.height - (button.y + button.height))).toBeLessThan(1);
  expect(panel.y).toBeGreaterThanOrEqual(0);
  expect(app.layout("id:new-dir:frame")).toEqual(panel);
});

test("with reduced motion the folder browser cross-fades between folders and still opens the chosen one", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, reducedMotion: true });
  await app.waitFor("id:new-dir");
  await browse(app, 2);
  await app.press("id:new-dir:row:app");
  await app.waitUntil(() => title(app) === "app");
  await app.waitFor("id:new-dir:row:src");
  await app.press("id:new-dir:back");
  await app.waitUntil(() => title(app) === "dev");
  await app.press("id:new-dir:open");
  await app.waitUntil(() => !app.shows("id:new-dir:panel"));
  expect(folder(app)).toBe("dev");
});

test("a new thread's header changes in place (no title flies) and rapid switches and Worker back settle on the last", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:session:m1:s1");
  app.clock!.pause();

  await app.press("id:session:m1:s1");
  await app.waitFor("id:thread-title");
  await app.clock!.runFor(40);
  expect(app.accessibility("id:thread-title")!.label).toBe("Refactor payment callback");
  expect(app.shows("id:title:m1:s1")).toBe(true);

  // Interrupting mid-fade lands on the latest thread.
  await app.press("id:session:m1:s2");
  await app.waitUntil(() => app.accessibility("id:thread-title")!.label === "Audit SQL migrations");
  await app.clock!.runFor(350);
  expect(app.viewStyle("id:thread-header")!.opacity).toBe(1);
  expect(app.shows("id:title:m1:s2")).toBe(true);

  // Workers list under the selected session only: back to s1, then its reviewer.
  await app.press("id:session:m1:s1");
  await app.waitUntil(() => app.accessibility("id:thread-title")!.label === "Refactor payment callback");
  await app.clock!.runFor(350);

  await app.press("id:worker:m1:s1:reviewer");
  await app.waitFor("id:thread-back");
  await app.clock!.runFor(350);
  expect(app.viewStyle("id:thread-header")!.opacity).toBe(1);
  expect(app.accessibility("id:thread-title")!.label).toBe("reviewer");
  expect(app.shows("id:composer")).toBe(false);

  await app.press("id:thread-back");
  await app.waitUntil(() => !app.shows("id:thread-back"));
  await app.clock!.runFor(350);
  expect(app.accessibility("id:thread-title")!.label).toBe("Refactor payment callback");
  expect(app.shows("id:composer")).toBe(true);
});

test("reduced motion switches thread titles with a FADE ms cross-fade, at its midpoint, without moving them", async () => {
  const app = await open("./SessionView.fixture.tsx", { ...VIEW, clock: {}, reducedMotion: true });
  await app.waitFor("id:session:m1:s1");
  app.clock!.pause();

  await app.press("id:session:m1:s1");
  await app.waitFor("id:thread-title");
  await app.clock!.runFor(180);
  expect(app.viewStyle("id:thread-header")!.opacity).toBe(1);

  await app.press("id:session:m1:s2");
  await app.clock!.runFor(FADE / 2 - 8);
  expect(app.accessibility("id:thread-title")!.label).toBe("Refactor payment callback");
  const out = await titleShown(app);
  expect(out > 0 && out < 1).toBe(true);
  await app.clock!.runFor(16);
  expect(app.accessibility("id:thread-title")!.label).toBe("Audit SQL migrations");
  expect(await titleShown(app)).toBeLessThan(1);
  await app.clock!.runFor(FADE / 2 + 8);
  expect(await titleShown(app)).toBe(1);
});

let titleSeq = 0;
/** The title's live opacity, read through the fixture. */
async function titleShown(app: App): Promise<number> {
  const seq = ++titleSeq;
  await app.host.send("read-title", seq);
  await app.waitUntil(() => app.texts().some((s) => s.startsWith(`title-shown:${seq}:`)));
  const line = app.texts().find((s) => s.startsWith(`title-shown:${seq}:`))!;
  return Number(line.slice(line.lastIndexOf(":") + 1));
}

test("cached thinking level flows from draft picker into session.create and locks onto the created session", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:composer-setup");
  await openSetup(app);
  expect(app.shows("id:composer-level")).toBe(false);

  await app.host.send("cache-catalog", {
    key: "m1:claude",
    catalog: {
      models: [{ id: "opus", name: "Opus" }],
      current: "opus",
      levels: [
        { id: "low", name: "Low" },
        { id: "high", name: "High" },
      ],
    },
  });
  await openSetup(app);
  await app.waitFor("id:composer-level");
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:2");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:High")).toBe(true);

  await app.type("id:composer-input", "Deep audit");
  await app.press("id:composer-send");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: "/work/pay", agent: "claude", model: "opus", text: "Deep audit", goal: false, level: "high" } })}`,
    ),
  ).toBe(true);
  expect(app.accessibility("id:composer-setup")!.disabled).toBe(true);
  expect(app.shows("id:composer-setup >> text:Claude Code · opus · High")).toBe(true);
});

test("automatic fallback to another agent clears the prior agent's thinking level in UI and session.create", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:composer-setup");
  const claude = {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  };
  const codex = {
    decl: { id: "codex", name: "Codex", detect: "codex", command: ["codex"] },
    builtin: true,
    found: { id: "codex", path: "/bin/codex", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["gpt"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  };
  await app.host.send("set-agents", [claude, codex]);
  await app.host.send("cache-catalog", {
    key: "m1:claude",
    catalog: { models: [{ id: "opus", name: "Opus" }], current: "opus", levels: [{ id: "high", name: "High" }] },
  });
  await app.host.send("cache-catalog", {
    key: "m1:codex",
    catalog: { models: [{ id: "gpt", name: "GPT" }], current: "gpt", levels: [{ id: "high", name: "High" }] },
  });
  await openSetup(app);
  await app.waitFor("id:composer-level");
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:1");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:High")).toBe(true);

  // Disable Claude externally: draft automatically falls back to Codex and must NOT inherit Claude's High level.
  await app.host.send("set-agents", [{ ...claude, enabled: { on: false, models: ["opus"], manual: [] } }, codex]);
  await openSetup(app);
  await app.waitUntil(() => app.shows("id:composer-agent >> text:Codex · gpt"));
  expect(app.shows("id:composer-level >> text:Default")).toBe(true);
  expect(app.shows("id:composer-level >> text:High")).toBe(false);

  await app.type("id:composer-input", "Fallback check");
  await app.press("id:composer-send");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: "/work/pay", agent: "codex", model: "gpt", text: "Fallback check", goal: false } })}`,
    ),
  ).toBe(true);
});

test("re-selecting the already-checked default model keeps High, while a catalog default shift clears it", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:composer-setup");
  const claudeOpusAndSonnet = {
    decl: { id: "claude", name: "Claude Code", detect: "claude", command: ["claude"] },
    builtin: true,
    found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
    enabled: { on: true, models: ["opus", "sonnet"], manual: [] },
    checks: null,
    fit: "worker",
    checking: false, login: false,
  };
  await app.host.send("set-agents", [claudeOpusAndSonnet]);
  await app.host.send("cache-catalog", {
    key: "m1:claude",
    catalog: {
      models: [
        { id: "opus", name: "Opus" },
        { id: "sonnet", name: "Sonnet" },
      ],
      current: "opus",
      levels: [{ id: "high", name: "High" }],
    },
  });
  await openSetup(app);
  await app.waitFor("id:composer-level");
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:1");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:High")).toBe(true);

  // Reopen agent menu and click already-checked default opus: High must survive both in UI and session.create.
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:0");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:High")).toBe(true);

  // If opus disappears from the catalog (default shifts to sonnet without edit), High must not carry over to sonnet.
  await app.host.send("set-agents", [{ ...claudeOpusAndSonnet, enabled: { on: true, models: ["sonnet"], manual: [] } }]);
  await app.host.send("cache-catalog", {
    key: "m1:claude",
    catalog: {
      models: [{ id: "sonnet", name: "Sonnet" }],
      current: "sonnet",
      levels: [{ id: "high", name: "High" }],
    },
  });
  await openSetup(app);
  await app.waitUntil(() => app.shows("id:composer-agent >> text:Claude Code · sonnet"));
  expect(app.shows("id:composer-level >> text:Default")).toBe(true);
  expect(app.shows("id:composer-level >> text:High")).toBe(false);

  // Restore opus, pick High, click checked opus again, and verify session.create sends level: "high".
  await app.host.send("set-agents", [claudeOpusAndSonnet]);
  await app.host.send("cache-catalog", {
    key: "m1:claude",
    catalog: {
      models: [
        { id: "opus", name: "Opus" },
        { id: "sonnet", name: "Sonnet" },
      ],
      current: "opus",
      levels: [{ id: "high", name: "High" }],
    },
  });
  await openSetup(app);
  await app.waitUntil(() => app.shows("id:composer-agent >> text:Claude Code · opus"));
  await app.press("id:composer-level");
  await app.waitFor("id:composer-level:menu");
  await app.press("id:composer-level:item:1");
  await app.waitUntil(() => !app.shows("id:composer-level:menu"));
  await openSetup(app);
  await app.press("id:composer-agent");
  await app.waitFor("id:composer-agent:menu");
  await app.press("id:composer-agent:item:0");
  await app.waitUntil(() => !app.shows("id:composer-agent:menu"));
  await openSetup(app);
  expect(app.shows("id:composer-level >> text:High")).toBe(true);

  await app.type("id:composer-input", "Keep high level");
  await app.press("id:composer-send");
  await app.waitFor("id:thread-header");
  expect(
    app.shows(
      `text:created:${JSON.stringify({ machine: "m1", req: { dir: "/work/pay", agent: "claude", model: "opus", text: "Keep high level", goal: false, level: "high" } })}`,
    ),
  ).toBe(true);
});

test("320x304 narrow phone draft keeps Extra High, Goal, Swarm, and Send reachable with long folder and 3 lines in en and zh-CN", async () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const app = await open("./SessionView.fixture.tsx", { width: 320, height: 304, platform: "ios", locale });
    await app.waitFor("id:composer-setup");
    await app.host.send("dir", "/work/transactions");
    await app.host.send("cache-catalog", {
      key: "m1:claude",
      catalog: {
        models: [{ id: "opus", name: "Opus" }],
        current: "opus",
        levels: [
          { id: "low", name: "Low" },
          { id: "xhigh", name: "Extra High" },
        ],
      },
    });
    await openSetup(app);
    await app.waitFor("id:composer-level");
    await app.press("id:composer-level");
    await app.waitFor("id:composer-level:menu");
    await app.press("id:composer-level:item:2");
    await app.waitUntil(() => !app.shows("id:composer-level:menu"));
    await openSetup(app);
    expect(app.shows("id:composer-level >> text:Extra High")).toBe(true);
    const panel = app.layout("id:composer-setup:panel")!;
    expect([panel.x >= 12, panel.x + panel.width <= 308]).toEqual([true, true]);

    await app.type("id:composer-input", "line one\nline two\nline three");
    await app.waitUntil(() => !app.accessibility("id:composer-send")!.disabled);

    const card = app.layout("id:composer-card")!;
    expect(app.layout("id:thread-title")!.x).toBe(card.x);
    for (const id of ["composer-level", "composer-goal", "composer-swarm", "composer-send"]) {
      let box = app.layout(`id:${id}`)!;
      // On a compact height the pickers are one row that scrolls sideways.
      if (box.clipped && app.shows("id:composer-pickers")) {
        const row = app.layout("id:composer-pickers")!;
        await app.scroll("id:composer-pickers", box.x < row.x ? box.x - row.x : box.x + box.width - (row.x + row.width));
        await app.wait(30);
        box = app.layout(`id:${id}`)!;
      }
      expect([id, box.clipped]).toEqual([id, false]);
      expect(box.y + box.height).toBeLessThanOrEqual(304);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
    }
  }
});

test("T207: opening the folder menu does not go through the machines' sessions again", async () => {
  const app = await open("./SessionView.fixture.tsx", VIEW);
  await app.waitFor("id:new-dir");
  const reads = async () => (await app.host.send("machine-reads"), app.texts().find((s) => s.startsWith("machine-reads:"))!);
  const before = await reads();
  await app.press("id:new-dir");
  await app.waitFor("id:new-dir:item:1");
  expect(await reads()).toBe(before);
});
