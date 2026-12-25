import { pathToFileURL } from "url";
import { expect, open, test, type App } from "nsh/test";
import { shortDir } from "./StatusLine";
import { within } from "./Attachments";

const VIEW = { width: 900, height: 700, platform: "windows" } as const;
/** The app's folder, whose files stand for the session's. */
const HERE = import.meta.url.replace(/^(file:\/\/|asset:)/, "").split("/src/")[0];
const url = (path: string) => pathToFileURL(`${HERE}/${path}`).href;
const draft = (app: App) => app.value("id:composer-input");

test("T227: a pasted image is attached and leaves the text alone; pasted text goes in as text", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.type("id:composer-input", "look ");
  await app.paste("id:composer-input", { files: ["assets/icon.png"] });
  await app.waitFor("id:attachment:icon.png");
  expect(draft(app)).toBe("look ");
  await app.paste("id:composer-input", { text: "here" });
  expect(draft(app)).toBe("look here");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.texts().some((x) => x.startsWith("look here|image:image/png:icon.png:")));
});

test("T227: files dropped on the card or pasted from a file manager: an image is attached, a file or folder of the session's folder named in the text, any other reported", async () => {
  for (const how of ["drop", "paste"] as const) {
    const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { dir: `${HERE}/src` } });
    await app.waitFor("id:composer-folder");
    const uris = [url("assets/icon.png"), url("src/App.tsx"), url("src/composer"), url("nsh.json"), url("src/no-such-file")];
    if (how === "drop") await app.dropFiles("id:composer-card", uris);
    else await app.paste("id:composer-input", { uris });
    await app.waitFor("id:attachment:icon.png");
    expect([how, draft(app)]).toEqual([how, "@App.tsx @composer/ "]);
    expect([how, app.accessibility("id:attach-error")!.label ?? app.accessibility("id:attach-error")!.name]).toEqual([how, "nsh.json is not an image or in the session folder\nFailed to read no-such-file"]);
    await app.press("id:composer-send");
    await app.waitUntil(() => app.texts().some((x) => x.includes("file:App.tsx")));
  }
});

test("T227: a file dropped on a session of another machine, which cannot reach it, is reported; an agent that takes no images says so", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { dir: `${HERE}/src`, away: "1", scenario: "blind" } });
  await app.waitFor("id:composer-folder");
  await app.dropFiles("id:composer-card", [url("src/App.tsx")]);
  await app.waitFor("text:App.tsx is not an image or in the session folder");
  await app.dropFiles("id:composer-card", [url("assets/icon.png")]);
  await app.waitFor("text:Selected agent does not support images");
  expect(draft(app)).toBe("");
});

test("T227: more images than a message carries are reported, the first ones kept", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.dropFiles("id:composer-card", Array.from({ length: 10 }, () => url("assets/icon.png")));
  await app.waitFor("text:Up to 8 images per message");
  expect(app.count("id:attachment:icon.png")).toBe(8);
});

test("T227: Up in an empty input brings back what was sent, newest first, Down goes back to the empty input; edited, or in a menu, the arrows are not taken", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.type("id:composer-input", "x");
  await app.clear("id:composer-input");
  const at = async (key: string) => (await app.keyboard.press(key), draft(app));
  expect([await at("up"), await at("up")]).toEqual(["third", "second\nline two"]);
  // The caret is in the second line, where Up is its own: it goes to the first, and Up then to the message before.
  expect(await at("up")).toBe("second\nline two");
  await app.host.send("caret", 3);
  expect([await at("up"), await at("up")]).toEqual(["first", "first"]);
  expect(await at("down")).toBe("second\nline two");
  expect([await at("down"), await at("down"), await at("down")]).toEqual(["third", "", ""]);
  await at("up");
  await app.type("id:composer-input", "!");
  expect([await at("up"), await at("down")]).toEqual(["third!", "third!"]);
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-suggest:command");
  expect(await at("up")).toBe("/");
});

test("T227: a phone's arrows and a session with nothing sent bring back nothing", async () => {
  const app = await open("./Extras.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await app.type("id:composer-input", "x");
  await app.clear("id:composer-input");
  await app.keyboard.press("up");
  expect(draft(app)).toBe("");
});

test("T227: the line under the card tells the setting, the folder, the branch and the context, at 320 wide all but the folder, with the setting uncut, and says the whole path to a screen reader", async () => {
  const dir = "/home/user/projects/a-rather-long-folder-name/relay-client-service";
  for (const [width, platform] of [[900, "windows"], [320, "ios"]] as const) {
    const app = await open("./Extras.fixture.tsx", { width, height: 700, platform, storage: { dir } });
    await app.waitFor("id:composer-branch");
    await app.wait(100);
    const card = app.layout("id:composer-card")!;
    let right = card.x - 0.5;
    expect([width, app.count("id:composer-folder")]).toEqual([width, width === 900 ? 1 : 0]);
    for (const id of ["composer-setup", ...(width === 900 ? ["composer-folder"] : []), "composer-branch", "composer-context"]) {
      const box = app.layout(`id:${id}`)!;
      expect([width, id, box.y >= card.y + card.height, box.x >= right - 8.5, box.width >= (id === "composer-context" ? 24 : 70), box.x + box.width <= card.x + card.width + 0.5, box.clipped]).toEqual([width, id, true, true, true, true, false]);
      right = box.x + box.width;
    }
    if (width === 900) expect(app.accessibility("id:composer-folder")!.label).toBe(dir);
    expect(app.accessibility("id:composer-branch")!.label).toBe("feature/relay-backoff");
  }
});

test("T227: the setting under the card is cut short only where nothing beside it has room to give, at every width", async () => {
  const right = (box: { x: number; width: number }) => box.x + box.width;
  let [cut, uncut] = [0, 0];
  for (const [branch, dir] of [["feature/relay-backoff", "/home/user/projects/relay-client-service"], ["main", "/w/p"], [null, "/w/p"]] as const) {
    const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { dir, scenario: "long-model" } });
    await app.waitFor("id:composer-folder");
    await app.host.send("branch", branch);
    await app.wait(100);
    const whole = app.layout("id:composer-setup")!.width;
    expect(whole > 240).toBe(true);
    for (let width = 900; width >= 300; width -= 20) {
      await app.setViewport(width, 700);
      await app.wait(20);
      const [setup, ring] = [app.layout("id:composer-setup")!, app.layout("id:composer-context")!];
      const beside = ["composer-folder", "composer-branch"].filter((id) => app.count(`id:${id}`) > 0).map((id) => app.layout(`id:${id}`)!);
      expect([width, ring.clipped, right(ring) <= width]).toEqual([width, false, true]);
      if (setup.width > whole - 1) {
        uncut++;
        continue;
      }
      cut++;
      const spare = ring.x - right(beside.at(-1) ?? setup);
      expect([width, branch, spare <= 25, beside.every((b) => b.width <= 73)]).toEqual([width, branch, true, true]);
    }
  }
  expect([cut > 5, uncut > 20]).toEqual([true, true]);
});

test("T227: on a phone 320 wide, in Chinese, with the key that compacts the context up, the setting keeps its least width whatever the branch's length, and nothing leaves the line", async () => {
  for (const branch of ["a", "develop", "develops", "feature/relay-backoff", null]) {
    const app = await open("./Extras.fixture.tsx", { width: 320, height: 700, platform: "ios", locale: "zh-CN", storage: { dir: "/w/p", scenario: "long-model-full" } });
    await app.waitFor("id:composer-compact");
    await app.host.send("branch", branch);
    await app.wait(100);
    const line = app.layout("id:composer-status")!;
    let right = line.x;
    for (const id of ["composer-setup", ...(branch ? ["composer-branch"] : []), "composer-compact", "composer-context"]) {
      const box = app.layout(`id:${id}`)!;
      expect([branch, id, box.x >= right - 0.5, box.width >= (id === "composer-setup" ? 72 : 24), box.x + box.width <= line.x + line.width + 0.5, box.clipped]).toEqual([branch, id, true, true, true, false]);
      right = box.x + box.width;
    }
  }
});

test("T227: a folder shows its last two parts, and a path is told from a neighbour whose name only starts the same", () => {
  expect(["C:\\Users\\me\\code\\alma", "/srv/app", "/srv", "C:\\"].map(shortDir)).toEqual(["code/alma", "srv/app", "srv", "C:"]);
  expect(within("C:\\Work\\App", "c:\\work\\app\\Src\\a.ts", true)).toBe("Src/a.ts");
  expect([within("/w/app", "/w/App/a", false), within("/w/app", "/w/app2/a", true), within("/w/app/", "/w/app", true)]).toEqual([null, null, null]);
});

test("T229: with the context nearly full and an agent that can compact it, a key sends that command and leaves the draft; below that there is none", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "full" } });
  await app.type("id:composer-input", "half a thought");
  await app.press("id:composer-compact");
  await app.waitFor("text:/compact|");
  expect(draft(app)).toBe("half a thought");
  const roomy = await open("./Extras.fixture.tsx", VIEW);
  await roomy.waitFor("id:composer-context");
  expect(roomy.count("id:composer-compact")).toBe(0);
});

test("T227: while an image is read neither Send nor Return sends; read, it goes with this message and none is left for the next", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { sendKey: "enter" } });
  await app.host.send("hold-read");
  await app.type("id:composer-input", "look");
  await app.paste("id:composer-input", { files: ["assets/icon.png"] });
  await app.waitUntil(() => !app.enabled("id:composer-send"));
  await app.keyboard.press("enter");
  await app.wait(100);
  expect([app.shows("text:-"), draft(app)]).toEqual([true, "look"]);
  await app.host.send("read");
  await app.waitFor("id:attachment:icon.png");
  await app.waitUntil(() => app.enabled("id:composer-send"));
  await app.press("id:composer-send");
  await app.waitUntil(() => app.texts().some((x) => x.startsWith("look|image:image/png:icon.png:")));
  expect(app.count("id:attachment:icon.png")).toBe(0);
});

test("T227: a file dropped before the drafts are read is named by the folder and in the session it was dropped on, whatever is open once they are", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { "held-store": "1", dir: `${HERE}/src` } });
  await app.waitFor("id:composer-folder");
  await app.dropFiles("id:composer-card", [url("src/composer/state.ts")]);
  await app.host.send("switch");
  await app.host.send("dir", `${HERE}/src/composer`);
  await app.wait(100);
  await app.host.send("load");
  await app.wait(400);
  expect(draft(app)).toBe("");
  await app.host.send("switch");
  await app.waitUntil(() => draft(app) !== "");
  expect(draft(app)).toBe("@composer/state.ts ");
});

test("T227: a new session takes images and names no file, whose path would be another folder's once it moves", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "draft", dir: `${HERE}/src` } });
  await app.waitFor("id:composer-card");
  await app.dropFiles("id:composer-card", [url("src/App.tsx"), url("assets/icon.png")]);
  await app.waitFor("id:attachment:icon.png");
  expect([draft(app), app.shows("text:App.tsx is not an image or in the session folder")]).toEqual(["", true]);
});

test("T227: two pastes read at once keep to the images a message carries", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.host.send("hold-read");
  await app.type("id:composer-input", "look");
  for (let i = 0; i < 2; i++) await app.paste("id:composer-input", { files: Array.from({ length: 5 }, () => "assets/icon.png") });
  await app.host.send("read");
  await app.waitUntil(() => app.texts().some((x) => x.startsWith("Up to 8 images per message")));
  await app.waitUntil(() => app.enabled("id:composer-send"));
  expect(app.count("id:attachment:icon.png")).toBe(8);
});

test("T227: before the stored drafts are read Up brings nothing back, and a dropped file is named after the stored draft once they are", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { "held-store": "1", "draft:m:s": "kept words", dir: `${HERE}/src` } });
  await app.waitFor("id:composer-folder");
  await app.host.send("caret", 0);
  await app.paste("id:composer-input", { text: "" });
  await app.keyboard.press("up");
  await app.dropFiles("id:composer-card", [url("src/App.tsx")]);
  await app.wait(300);
  expect(draft(app)).toBe("");
  await app.host.send("load");
  await app.waitUntil(() => draft(app) !== "" && draft(app) !== "kept words");
  expect(draft(app)).toBe("kept words @App.tsx ");
});

test("T227: only Windows takes a folder's name whatever its case", async () => {
  for (const [platform, named] of [["windows", true], ["macos", false], ["linux", false]] as const) {
    const app = await open("./Extras.fixture.tsx", { ...VIEW, platform, storage: { dir: `${HERE}/SRC` } });
    await app.waitFor("id:composer-folder");
    await app.dropFiles("id:composer-card", [url("src/App.tsx")]);
    await app.waitUntil(() => draft(app) !== "" || app.shows("id:attach-error"));
    expect([platform, draft(app)]).toEqual([platform, named ? "@App.tsx " : ""]);
  }
});

test("T227: Up keeps its place among the messages when earlier pages are read in", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.type("id:composer-input", "x");
  await app.clear("id:composer-input");
  const at = async (key: string) => (await app.keyboard.press(key), draft(app));
  expect(await at("up")).toBe("third");
  await app.host.send("older");
  await app.wait(50);
  expect(await at("up")).toBe("second\nline two");
  expect(await at("down")).toBe("third");
  expect(await at("down")).toBe("");
});
