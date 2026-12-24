import { expect, open, test } from "nsh/test";
import { costText } from "./ContextRing";

const VIEW = { width: 960, height: 640, platform: "windows" } as const;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test("an image picked for an agent that takes images rides with the message and leaves the composer once sent", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  app.onPick((pick) => (pick.kind === "images" ? [{ name: "cat.png", type: "image/png", data: PNG }] : null));
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("id:attachment:cat.png");
  expect(app.picks()[0].maxDimension).toBe(2048);
  await app.type("id:composer-input", "what is this");
  await app.press("id:composer-send");
  await app.waitFor(`text:what is this|image:image/png:cat.png:${Buffer.from(PNG).toString("base64").length}`);
  await app.waitUntil(() => !app.shows("id:attachment:cat.png"));
});

test("an image over 5 MB is refused by name, and removing a chip drops it from the message", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  app.onPick(() => [
    { name: "huge.png", type: "image/png", data: new Uint8Array(5 * 1024 * 1024 + 1) },
    { name: "a.png", type: "image/png", data: PNG },
  ]);
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("text:huge.png exceeds 5 MB limit");
  await app.waitFor("id:attachment:a.png");
  expect(app.shows("id:attachment:huge.png")).toBe(false);
  await app.press("id:attachment-remove:a.png");
  await app.type("id:composer-input", "go");
  await app.press("id:composer-send");
  await app.waitFor("text:go|");
});

test("an agent without images offers no attach key, and images already attached block Send with the reason", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  app.onPick(() => [{ name: "cat.png", type: "image/png", data: PNG }]);
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("id:attachment:cat.png");
  await app.type("id:composer-input", "look");
  await app.press("id:blind");
  await app.waitUntil(() => !app.shows("id:composer-attach"));
  expect(app.shows("text:Selected agent does not support images")).toBe(true);
  expect(app.enabled("id:composer-send")).toBe(false);
  await app.press("id:attachment-remove:cat.png");
  await app.waitUntil(() => app.enabled("id:composer-send"));
});

test("an image that would take the message past 8 MB is refused by name, and at 8 images the attach key turns off", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  const big = new Uint8Array(3 * 1024 * 1024);
  app.onPick(() => [
    { name: "one.png", type: "image/png", data: big },
    { name: "two.png", type: "image/png", data: big },
  ]);
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("text:Adding two.png exceeds the 8 MB message limit");
  expect(app.shows("id:attachment:one.png")).toBe(true);
  expect(app.shows("id:attachment:two.png")).toBe(false);
  await app.press("id:attachment-remove:one.png");
  app.onPick((pick) => Array.from({ length: pick.limit }, (_, i) => ({ name: `p${i}.png`, type: "image/png", data: PNG })));
  await app.press("id:composer-attach");
  await app.waitFor("id:attachment:p7.png");
  expect(app.picks()[1].limit).toBe(8);
  expect(app.enabled("id:composer-attach")).toBe(false);
  await app.press("id:attachment-remove:p0.png");
  await app.press("id:composer-attach");
  await app.waitUntil(() => app.picks().length === 3);
  expect(app.picks()[2].limit).toBe(1);
});

test("a slash at the start lists the agent's commands; the arrows and Return pick one into the text", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-suggest:command");
  expect(app.shows("text:/review")).toBe(true);
  expect(app.shows("text:Summarize the conversation")).toBe(true);
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "/compact ");
  expect(app.shows("id:composer-suggest:command")).toBe(false);
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "/zz");
  await app.waitFor("text:No matching commands");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:composer-suggest:command"));
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-suggest:command");
});

test("T211: two commands of one name each keep a row of their own as the query narrows and widens (I80)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "twins" } });
  await app.waitFor("id:composer-input");
  const shown = () => ["Review the current changes", "The other one", "Summarize the conversation"].map((d) => app.count(`text:${d}`));
  for (const [typed, want] of [["/", [1, 1, 1]], ["/re", [1, 1, 0]], ["/", [1, 1, 1]], ["/co", [0, 0, 1]], ["/r", [1, 1, 0]]] as const) {
    await app.clear("id:composer-input");
    await app.type("id:composer-input", typed);
    await app.waitUntil(() => app.value("id:composer-input") === typed);
    await app.wait(50);
    expect([typed, shown()]).toEqual([typed, [...want]]);
  }
});

test("with no matching row the / and @ menus leave Return to send what was typed", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { sendKey: "enter" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/zz");
  await app.waitFor("text:No matching commands");
  await app.keyboard.press("enter");
  await app.waitFor("text:/zz|");
  await app.waitUntil(() => app.value("id:composer-input") === "");
  await app.type("id:composer-input", "see @nothing-like-it");
  await app.waitFor("text:No matching files");
  await app.keyboard.press("enter");
  await app.waitFor("text:see @nothing-like-it|");
});

test("the / menu shows each command's argument hint, then the enabled skills under Skills; a picked skill becomes an attachment and the / text goes (T126)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:suggest-skill:tidy");
  expect([app.shows("text:Commands"), app.shows("text:Skills"), app.shows("text:Tidy the code")]).toEqual([true, true, true]);
  expect([app.shows("id:suggest-hint:review"), app.shows("text:<path>")]).toEqual([true, true]);
  await app.type("id:composer-input", "ti");
  await app.waitUntil(() => !app.shows("id:suggest:review"));
  expect([app.shows("text:Commands"), app.shows("text:No matching commands"), app.shows("text:Skills")]).toEqual([false, false, true]);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "");
  await app.waitFor("id:attachment:tidy");
  expect(app.shows("id:composer-suggest:command")).toBe(false);
  await app.type("id:composer-input", "go");
  await app.press("id:composer-send");
  await app.waitFor("text:go|skill:tidy");
});

test("the arrows run from the last command on to the skills (T126)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:suggest-skill:tidy");
  for (const _ of [0, 1]) await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:attachment:tidy");
  expect(app.value("id:composer-input")).toBe("");
});

test("while the skills load or after their list failed, Skills says so and the commands still pick (T126)", async () => {
  const slow = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "skills-slow" } });
  await slow.waitFor("id:composer-input");
  await slow.type("id:composer-input", "/");
  await slow.waitFor("text:Loading skills");
  expect(slow.shows("id:suggest:review")).toBe(true);
  await slow.host.send("answer");
  await slow.waitFor("id:suggest-skill:tidy");
  expect(slow.shows("text:Loading skills")).toBe(false);
  const failed = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "skills-fail" } });
  await failed.waitFor("id:composer-input");
  await failed.type("id:composer-input", "/");
  await failed.waitFor("text:Failed to load skills");
  await failed.keyboard.press("enter");
  await failed.waitUntil(() => failed.value("id:composer-input") === "/review ");
});

test("the skills follow the folder the menu is open for: a late list of the folder left behind is dropped (T126)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "skills-slow" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("text:Loading skills");
  await app.host.send("folder");
  await app.waitFor("id:suggest-skill:lint");
  await app.host.send("answer");
  await app.wait(100);
  expect([app.shows("id:suggest-skill:lint"), app.shows("id:suggest-skill:tidy")]).toEqual([true, false]);
});

test("while the skills source is null the menu offers none of the skills listed before, and the commands still show (T132)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:suggest-skill:tidy");
  await app.host.send("unlisted");
  await app.waitUntil(() => !app.shows("id:suggest-skill:tidy"));
  expect(app.shows("text:Loading skills")).toBe(true);
  expect(app.shows("id:suggest:review")).toBe(true);
});

test("a skill picked again while the message it went with is out stays with the next message (T126)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "hold" } });
  await app.waitFor("id:composer-input");
  for (const round of [0, 1]) {
    await app.type("id:composer-input", "/ti");
    await app.waitFor("id:suggest-skill:tidy");
    await app.keyboard.press("enter");
    await app.waitFor("id:attachment:tidy");
    await app.type("id:composer-input", round ? "next" : "go");
    if (!round) {
      await app.press("id:composer-send");
      await app.waitFor("text:go|skill:tidy");
      await app.clear("id:composer-input");
    }
  }
  await app.host.send("release");
  await app.waitUntil(() => app.enabled("id:composer-send"));
  expect([app.value("id:composer-input"), app.shows("id:attachment:tidy")]).toEqual(["next", true]);
  await app.press("id:composer-send");
  await app.waitFor("text:next|skill:tidy");
});

test("a skill whose name has a space is picked by typing it; a listed command followed by a space takes arguments with the menu shut (T126)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/fix b");
  await app.waitFor("id:suggest-skill:fix bug");
  expect(app.shows("id:suggest:review")).toBe(false);
  await app.keyboard.press("enter");
  await app.waitFor("id:attachment:fix bug");
  expect(app.value("id:composer-input")).toBe("");
  await app.type("id:composer-input", "/review a");
  await app.wait(100);
  expect([app.shows("id:composer-suggest:command"), app.value("id:composer-input")]).toEqual([false, "/review a"]);
  await app.press("id:composer-send");
  await app.waitFor("text:/review a|skill:fix bug");
});

test("with only skills matching, Skills takes the heading above the rows, as Commands does (T126)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "short" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/ti");
  await app.waitFor("id:suggest-skill:tidy");
  const heading = app.layout("text:Skills")!;
  const rows = app.layout("id:composer-suggest-rows")!;
  const tidy = app.layout("id:suggest-skill:tidy")!;
  expect([heading.y + heading.height <= rows.y + 1, tidy.y >= rows.y - 1, tidy.y + tidy.height <= rows.y + rows.height + 1, app.shows("text:Commands")]).toEqual([true, true, true, false]);
});

test("with the focus in another input the open menu leaves Return to it", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "see @");
  await app.waitFor("id:suggest:src/main.rs");
  await app.type("id:elsewhere-input", "x");
  await app.keyboard.press("enter");
  await app.wait(200);
  expect(app.shows("id:attachment:src/main.rs")).toBe(false);
  expect(app.value("id:composer-input")).toBe("see @");
});

test("on a small phone with its header and the keyboard up, the @ menu drops its heading and takes the one extra slot, the attachments fold to a count in the input row, and Send stays above the keyboard", async () => {
  const app = await open("./Extras.fixture.tsx", { width: 320, height: 640, platform: "android", storage: { scenario: "tight" } });
  app.onPick(() => [
    { name: "a.png", type: "image/png", data: PNG },
    { name: "b.png", type: "image/png", data: PNG },
  ]);
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("id:composer-attachments-count");
  expect(app.accessibility("id:composer-attachments-count")!.label).toBe("2 attached");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/m0.rs");
  const header = app.layout("id:header")!;
  const menu = app.layout("id:composer-suggest:file")!;
  const send = app.layout("id:composer-send")!;
  expect(menu.y >= header.y + header.height).toBe(true);
  expect(send.y + send.height <= 640 - 312).toBe(true);
  // The compact menu spends no row on its heading (T84 (2)).
  expect(app.layout("id:suggest:src/m0.rs")!.y - menu.y).toBeLessThan(8);
  const count = app.layout("id:composer-attachments-count")!;
  expect([count.clipped, count.y + count.height <= 640 - 312, app.shows("id:composer-attachments")]).toEqual([false, true, false]);
});

test("arrowing past the rows in view scrolls the menu so the picked row is the one shown", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "short" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/m0.rs");
  for (let i = 0; i < 7; i++) await app.keyboard.press("down");
  await app.wait(100);
  const rows = app.layout("id:composer-suggest-rows")!;
  const seventh = app.layout("id:suggest:src/m7.rs")!;
  expect(seventh.y >= rows.y - 1 && seventh.y + seventh.height <= rows.y + rows.height + 1).toBe(true);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@src/m7.rs ");
});

test("an image that would push the message past 8 MB is refused, and text that grows past it turns Send off", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  const big = new Uint8Array(5_000_000);
  app.onPick(() => [{ name: "big.png", type: "image/png", data: big }]);
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("id:attachment:big.png");
  await app.press("id:grow");
  await app.waitFor("text:Message exceeds 8 MB; remove attachments or text");
  expect(app.enabled("id:composer-send")).toBe(false);
  await app.press("id:attachment-remove:big.png");
  await app.waitUntil(() => app.enabled("id:composer-send"));
  expect(app.shows("text:Message exceeds 8 MB; remove attachments or text")).toBe(false);
  await app.press("id:composer-attach");
  await app.waitFor("text:Adding big.png exceeds the 8 MB message limit");
  expect(app.shows("id:attachment:big.png")).toBe(false);
});

test("a send Core refuses keeps the text and the attachments", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "refuse" } });
  app.onPick(() => [{ name: "cat.png", type: "image/png", data: PNG }]);
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("id:attachment:cat.png");
  await app.type("id:composer-input", "look");
  await app.press("id:composer-send");
  await app.wait(200);
  expect(app.value("id:composer-input")).toBe("look");
  expect(app.shows("id:attachment:cat.png")).toBe(true);
});

test("each image refused in one pick is listed, and the list clears once a message is sent", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  const huge = new Uint8Array(5 * 1024 * 1024 + 1);
  app.onPick(() => ["x", "y", "z"].map((n) => ({ name: `${n}.png`, type: "image/png", data: huge })));
  await app.waitFor("id:composer-attach");
  await app.press("id:composer-attach");
  await app.waitFor("text:x.png exceeds 5 MB limit\ny.png exceeds 5 MB limit\nz.png exceeds 5 MB limit");
  await app.type("id:composer-input", "go");
  await app.press("id:composer-send");
  await app.waitUntil(() => !app.shows("id:attach-error"));
});

test("an @ word lists the session's files, a pick writes @path in its place, and the file goes with the message while the text still names it (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "look at @rs");
  await app.waitFor("id:suggest:src/main.rs");
  expect([app.shows("id:suggest:src/"), app.shows("id:suggest:README.md")]).toEqual([false, false]);
  await app.press("id:suggest:src/lib.rs");
  await app.waitUntil(() => app.value("id:composer-input") === "look at @src/lib.rs ");
  expect([app.shows("id:composer-suggest:file"), app.shows("id:attachment:src/lib.rs"), app.shows("id:composer-attachments-count")]).toEqual([false, false, false]);
  await app.type("id:composer-input", "please");
  await app.press("id:composer-send");
  await app.waitFor("text:look at @src/lib.rs please|file:src/lib.rs");
});

test("a file the menu wrote and the text no longer names stays out of the message (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@lib");
  await app.waitFor("id:suggest:src/lib.rs");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@src/lib.rs ");
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "@src/lib.rsx and src/lib.rs");
  await app.keyboard.press("escape");
  await app.press("id:composer-send");
  await app.waitFor("text:@src/lib.rsx and src/lib.rs|");
});

test("a folder is offered too, and picking it writes @folder/ as text only and keeps the menu open on its contents (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@sr");
  await app.waitFor("id:suggest:src/");
  await app.press("id:suggest:src/");
  await app.waitUntil(() => app.value("id:composer-input") === "@src/");
  await app.waitFor("text:asked:src/");
  await app.waitFor("id:suggest:src/main.rs");
  await app.keyboard.press("escape");
  await app.type("id:composer-input", " tour");
  await app.press("id:composer-send");
  await app.waitFor("text:@src/ tour|");
});

test("while the next @ query is out the menu keeps the earlier rows that still match, without a loading flash, and Return picks from them (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "slow" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@ma");
  await app.waitFor("id:suggest:src/main.rs");
  await app.type("id:composer-input", "in");
  await app.waitFor("text:asked:main");
  expect([app.shows("id:suggest:src/main.rs"), app.shows("id:composer-suggest-note")]).toEqual([true, false]);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@src/main.rs ");
});

test("each @ query goes to Core and the menu shows Core's answer for the latest one", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@");
  await app.waitFor("id:suggest:src/lib.rs");
  await app.type("id:composer-input", "mai");
  await app.waitFor("text:asked:mai");
  await app.waitFor("id:suggest:src/main.rs");
  expect(app.shows("id:suggest:src/lib.rs")).toBe(false);
});

test("while a newer @ query is out, Return and Tab do not pick an older row it rules out", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "slow" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@lib");
  await app.waitFor("id:suggest:src/lib.rs");
  for (const _ of "lib") await app.keyboard.press("backspace");
  await app.type("id:composer-input", "main");
  expect(app.shows("id:suggest:src/lib.rs")).toBe(false);
  await app.keyboard.press("enter");
  await app.keyboard.press("tab");
  expect(app.value("id:composer-input")).toBe("@main");
  await app.waitFor("id:suggest:src/main.rs");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@src/main.rs ");
});

test("only the first @ query skips the pause: keys typed while it is out wait and go as one query (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, clock: {}, storage: { scenario: "slow" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@");
  await app.clock!.runFor(10);
  for (const key of "abc") {
    await app.type("id:composer-input", key);
    await app.clock!.runFor(30);
  }
  await app.clock!.runFor(200);
  expect([app.shows("text:lists:2"), app.shows("text:asked:abc")]).toEqual([true, true]);
});

test("a menu open in two sessions on the same @ word shows each session's own rows after a switch (T125, B496)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "two" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/main.rs");
  await app.host.send("switch");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:t/m.rs");
  await app.host.send("switch");
  await app.wait(200);
  expect([app.shows("id:suggest:t/m.rs"), app.shows("id:suggest:src/main.rs")]).toEqual([false, false]);
  await app.host.send("answer");
  await app.waitFor("id:suggest:src/main.rs");
});

test("an @ word replaced at once by a / command turns the menu into the command menu without asking Core for files (T125, B496)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@m");
  await app.waitFor("id:suggest:src/main.rs");
  const lists = app.texts().find((x) => x.startsWith("lists:"));
  await app.host.send("replace", "/review");
  await app.waitFor("id:composer-suggest:command");
  await app.wait(300);
  expect([app.shows("id:composer-suggest:file"), app.texts().find((x) => x.startsWith("lists:")), app.shows("text:/review")]).toEqual([false, lists, true]);
});

test("a file deleted from the text stays out of the message, also when a folder picked later starts with its path (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@note");
  await app.waitFor("id:suggest:notes");
  await app.press("id:suggest:notes");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes ");
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "@old");
  await app.waitFor("id:suggest:notes old/");
  await app.press("id:suggest:notes old/");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes old/");
  await app.waitFor("text:asked:notes old/");
  await app.keyboard.press("escape");
  await app.press("id:composer-send");
  await app.waitFor("text:@notes old/|");
});

test("a file deleted from the text and typed again by hand is not a reference any more (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@note");
  await app.waitFor("id:suggest:notes");
  await app.press("id:suggest:notes");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes ");
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "@notes");
  await app.keyboard.press("escape");
  await app.type("id:composer-input", " x");
  await app.press("id:composer-send");
  await app.waitFor("text:@notes x|");
});

test("a file the draft still names after a send it went with stays a reference for the next send (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "hold" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@lib");
  await app.waitFor("id:suggest:src/lib.rs");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@src/lib.rs ");
  await app.press("id:composer-send");
  await app.waitFor("text:@src/lib.rs |file:src/lib.rs");
  await app.type("id:composer-input", "again");
  await app.host.send("release");
  await app.waitUntil(() => app.enabled("id:composer-send"));
  expect(app.value("id:composer-input")).toBe("@src/lib.rs again");
  await app.press("id:composer-send");
  await app.waitFor("text:@src/lib.rs again|file:src/lib.rs");
});

test("a file replaced in place by a longer folder is no reference once the folder's slash is deleted (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@note");
  await app.waitFor("id:suggest:notes");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes ");
  await app.keyboard.press("backspace");
  await app.waitFor("id:suggest:notes old/");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes old/");
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes old");
  await app.press("id:composer-send");
  await app.waitFor("text:@notes old|");
});

test("a draft put in from elsewhere drops the references it does not name, and typing the path again does not bring one back (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@note");
  await app.waitFor("id:suggest:notes");
  await app.press("id:suggest:notes");
  await app.waitUntil(() => app.value("id:composer-input") === "@notes ");
  await app.host.send("replace", "x");
  await app.waitUntil(() => app.value("id:composer-input") === "x");
  await app.type("id:composer-input", " @notes");
  await app.keyboard.press("escape");
  await app.press("id:composer-send");
  await app.waitFor("text:x @notes|");
});

test("a file picked again while the first send is out stays with the new draft once that send succeeds (T125)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "hold" } });
  await app.waitFor("id:composer-input");
  for (const round of [0, 1]) {
    if (round) await app.clear("id:composer-input");
    await app.type("id:composer-input", "@lib");
    await app.waitFor("id:suggest:src/lib.rs");
    await app.keyboard.press("enter");
    await app.waitUntil(() => app.value("id:composer-input") === "@src/lib.rs ");
    if (!round) {
      await app.press("id:composer-send");
      await app.waitFor("text:@src/lib.rs |file:src/lib.rs");
    }
  }
  await app.host.send("release");
  await app.waitUntil(() => app.enabled("id:composer-send"));
  expect(app.value("id:composer-input")).toBe("@src/lib.rs ");
  await app.type("id:composer-input", "more");
  await app.press("id:composer-send");
  await app.waitFor("text:@src/lib.rs more|file:src/lib.rs");
});

test("a failed folder listing shows in the @ menu", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "nofiles" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@");
  await app.waitFor("text:Failed to load files");
});

test("a draft has no session folder to list, so @ opens nothing", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "draft" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@src");
  await app.wait(200);
  expect(app.shows("id:composer-suggest:file")).toBe(false);
  expect(app.shows("text:lists:0")).toBe(true);
});

test("the context ring stands alone, with the percent only in its screen reader label (T188)", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-context");
  expect([app.texts().some((x) => x.includes("%")), app.shows("id:composer-context-hint")]).toEqual([false, false]);
  expect(app.accessibility("id:composer-context")?.label).toBe("Context 42% (84,000 / 200,000)");
  const full = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "full" } });
  await full.waitFor("id:composer-context");
  expect(full.accessibility("id:composer-context")?.label).toBe("Context 95% (190,000 / 200,000)");
});

for (const os of ["windows", "macos", "linux"] as const) {
  test(`on ${os} keyboard focus on the context ring shows its hint as hover does, until the focus leaves, and Send stays put (T188)`, async () => {
    const app = await open("./Extras.fixture.tsx", { ...VIEW, platform: os, storage: { scenario: "priced" } });
    await app.waitFor("id:composer-context");
    const send = app.layout("id:composer-send")!;
    for (let i = 0; i < 40 && !app.shows("id:composer-context-hint"); i++) await app.keyboard.press("tab");
    expect([app.count("id:composer-context-hint"), app.shows("text:Context 42% (84,000 / 200,000)"), app.shows("text:Session cost 1.25 USD")]).toEqual([1, true, true]);
    expect(app.layout("id:composer-send")!.x).toBe(send.x);
    await app.keyboard.press("tab");
    await app.waitUntil(() => !app.shows("id:composer-context-hint"));
  });
}

for (const os of ["android", "ios"] as const) {
  test(`on ${os} a tap on the context ring shows the percent above it, a second tap puts it away, and Send stays put (T188, A106)`, async () => {
    const app = await open("./Extras.fixture.tsx", { width: 320, height: 640, platform: os });
    await app.waitFor("id:composer-context");
    expect(app.shows("text:42%")).toBe(false);
    const send = app.layout("id:composer-send")!;
    await app.press("id:composer-context");
    await app.waitFor("text:42%");
    const ring = app.layout("id:composer-context")!;
    const hint = app.layout("id:composer-context-hint")!;
    expect([hint.clipped, hint.x >= 0, hint.y + hint.height <= ring.y + 1]).toEqual([false, true, true]);
    expect([app.layout("id:composer-send")!.x, app.layout("id:composer-send")!.y]).toEqual([send.x, send.y]);
    expect(app.accessibility("id:composer-context")?.label).toBe("Context 42% (84,000 / 200,000)");
    await app.press("id:composer-context");
    await app.waitUntil(() => !app.shows("text:42%"));
  });
}

test("the context ring's hint adds the session cost the agent reports", async () => {
  const plain = await open("./Extras.fixture.tsx", VIEW);
  await plain.waitFor("id:composer-context");
  await plain.hover("id:composer-context");
  await plain.waitFor("id:composer-context-hint");
  expect(plain.shows("text:Context 42% (84,000 / 200,000)")).toBe(true);
  expect(plain.accessibility("id:composer-context")?.label).toBe("Context 42% (84,000 / 200,000)");
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "priced" } });
  await app.waitFor("id:composer-context");
  expect(app.accessibility("id:composer-context")?.label).toBe("Context 42% (84,000 / 200,000)\nSession cost 1.25 USD");
  await app.hover("id:composer-context");
  await app.waitFor("text:Session cost 1.25 USD");
  const costs = [costText({ amount: 40, unit: "credits" }), costText({ amount: 0.125, unit: "credits" }), costText({ amount: 3, unit: "EUR" }), costText({ amount: 1e21, unit: "USD" }), costText({ amount: 12345.678, unit: "円" })];
  expect(costs).toEqual(["40 credits", "0.13 credits", "3.00 EUR", "1,000,000,000,000,000,000,000.00 USD", "12,345.68 円"]);
});

test("with Return as the send key, Return in an open / menu picks the row and sends nothing (T127)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { sendKey: "enter" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "/");
  await app.waitFor("id:composer-suggest:command");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:composer-input") === "/compact ");
  expect(app.shows("text:-")).toBe(true);
  await app.submit("id:composer-input");
  await app.waitUntil(() => !app.shows("text:-"));
  expect(app.value("id:composer-input")).toBe("");
});

test("drafts (A78): a session's draft reaches storage 400 ms after the last key, stays with its session when another opens, leaves storage once sent, and comes back after a restart (T128)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "hello");
  await app.clock!.runFor(399);
  expect(app.storage()["draft:m:s"]).toBe(undefined);
  await app.clock!.runFor(1);
  await app.waitUntil(() => app.storage()["draft:m:s"] === "hello");
  await app.host.send("switch");
  await app.waitUntil(() => app.value("id:composer-input") === "");
  await app.type("id:composer-input", "other");
  await app.clock!.runFor(400);
  await app.host.send("switch");
  await app.waitUntil(() => app.value("id:composer-input") === "hello");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.value("id:composer-input") === "");
  expect([app.storage()["draft:m:s"], app.storage()["draft:m:t"]]).toEqual([undefined, "other"]);

  const again = await open("./Extras.fixture.tsx", { ...VIEW, storage: { "draft:m:s": "kept", "draft:m:t": "too" } });
  await again.waitUntil(() => again.value("id:composer-input") === "kept");
  await again.host.send("switch");
  await again.waitUntil(() => again.value("id:composer-input") === "too");
});

test("new-session drafts (A78): a new session's draft stays when another new session opens; a send that creates the session, or whose draft moved to another machine, removes the draft of the machine it was typed for at once (T128)", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, clock: {}, storage: { scenario: "create", "draft:n:new": "on n" } });
  await app.waitFor("id:composer-input");
  await app.host.send("new");
  await app.type("id:composer-input", "plan");
  await app.clock!.runFor(400);
  await app.waitUntil(() => app.storage()["draft:m:new"] === "plan");
  await app.host.send("new");
  await app.waitUntil(() => app.value("id:composer-input") === "plan");
  await app.clock!.runFor(1000);
  expect(app.storage()["draft:m:new"]).toBe("plan");
  await app.press("id:composer-send");
  await app.waitUntil(() => app.value("id:composer-input") === "on n");
  expect([app.texts().includes("plan|"), app.storage()["draft:m:new"], app.storage()["draft:n:new"]]).toEqual([true, undefined, "on n"]);

  const moved = await open("./Extras.fixture.tsx", { ...VIEW, clock: {}, storage: { scenario: "moved" } });
  await moved.waitFor("id:composer-input");
  await moved.host.send("new");
  await moved.type("id:composer-input", "plan");
  await moved.clock!.runFor(400);
  await moved.waitUntil(() => moved.storage()["draft:m:new"] === "plan");
  await moved.press("id:composer-send");
  await moved.waitUntil(() => moved.texts().includes("plan|"));
  expect([moved.value("id:composer-input"), moved.storage()["draft:m:new"]]).toEqual(["plan", undefined]);
});

test("T139a T124③: on a landscape phone with the keyboard up, a long error scrolls and Send stays above the keyboard", async () => {
  const app = await open("./Extras.fixture.tsx", { width: 844, height: 390, platform: "android", storage: { scenario: "landscape" } });
  await app.waitFor("id:composer-error");
  await app.wait(100);
  const send = app.layout("id:composer-send")!;
  const notes = app.layout("id:composer-notes")!;
  expect([send.clipped, send.y + send.height <= 390 - 220, notes.y >= 0, notes.height < app.layout("id:composer-error")!.height]).toEqual([false, true, true, true]);
});

test("T207: a restart brings a draft's @ files back as references with its text", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, clock: {} });
  await app.type("id:composer-input", "see @READ");
  await app.clock!.runFor(200);
  await app.press("id:suggest:README.md");
  await app.waitUntil(() => app.value("id:composer-input") === "see @README.md ");
  await app.clock!.runFor(400);
  const kept = app.storage();
  const again = await open("./Extras.fixture.tsx", { ...VIEW, storage: kept });
  await again.waitUntil(() => again.value("id:composer-input") === "see @README.md ");
  await again.press("id:composer-send");
  await again.waitFor("text:see @README.md |file:README.md");
  await again.waitUntil(() => again.storage()["draft:m:s"] === undefined);
});

test("T207: typing reads neither the models' names nor the attached images again", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.host.send("counted");
  await app.type("id:composer-input", "a");
  const count = async () => (await app.host.send("count"), app.texts().find((s) => s.startsWith("names:"))!);
  const before = await count();
  expect(Number(before.match(/bytes:(\d+)/)![1])).toBeGreaterThan(0);
  await app.type("id:composer-input", "bcdefgh");
  await app.waitUntil(() => app.value("id:composer-input") === "abcdefgh");
  expect(await count()).toBe(before);
});

test("T207: New on an open draft keeps its images and skills with its text; New from a session starts without them, and those of a draft being sent go only with it", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, clock: {} });
  await app.waitFor("id:composer-input");
  await app.host.send("new");
  await app.type("id:composer-input", "plan");
  await app.host.send("attach");
  await app.clock!.runFor(400);
  await app.host.send("new");
  await app.waitUntil(() => app.value("id:composer-input") === "plan");
  expect([app.shows("id:attachment:shot.png"), app.shows("id:attachment:tidy")]).toEqual([true, true]);
  await app.host.send("switch");
  await app.host.send("new");
  await app.waitUntil(() => app.value("id:composer-input") === "plan");
  expect(app.shows("id:composer-attachments")).toBe(false);

  const held = await open("./Extras.fixture.tsx", { ...VIEW, clock: {}, storage: { scenario: "hold" } });
  await held.waitFor("id:composer-input");
  await held.host.send("new");
  await held.type("id:composer-input", "go");
  await held.host.send("attach");
  await held.press("id:composer-send");
  await held.host.send("new");
  await held.waitUntil(() => held.value("id:composer-input") === "");
  expect(held.shows("id:composer-attachments")).toBe(false);
});
