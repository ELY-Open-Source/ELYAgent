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
  await app.waitFor("id:attachment:src/m7.rs");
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

test("an @ word lists the session's files, a pick attaches the file in its place, and it goes with the message", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "look at @rs");
  await app.waitFor("id:suggest:src/main.rs");
  expect(app.shows("id:suggest:src")).toBe(false);
  expect(app.shows("id:suggest:README.md")).toBe(false);
  await app.press("id:suggest:src/lib.rs");
  await app.waitFor("id:attachment:src/lib.rs");
  expect(app.value("id:composer-input")).toBe("look at ");
  await app.type("id:composer-input", "@");
  await app.waitFor("id:suggest:src/main.rs");
  expect(app.shows("id:suggest:src/lib.rs")).toBe(false);
  await app.keyboard.press("escape");
  await app.clear("id:composer-input");
  await app.type("id:composer-input", "look at please");
  await app.press("id:composer-send");
  await app.waitFor("text:look at please|file:src/lib.rs");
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

test("while a newer @ query is out, Return and Tab do not pick from the older answer", async () => {
  const app = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "slow" } });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", "@lib");
  await app.waitFor("id:suggest:src/lib.rs");
  for (const _ of "lib") await app.keyboard.press("backspace");
  await app.type("id:composer-input", "main");
  await app.keyboard.press("enter");
  await app.keyboard.press("tab");
  expect(app.shows("id:attachment:src/lib.rs")).toBe(false);
  expect(app.value("id:composer-input")).toBe("@main");
  await app.waitFor("id:suggest:src/main.rs");
  await app.keyboard.press("enter");
  await app.waitFor("id:attachment:src/main.rs");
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
  expect(app.shows("text:0")).toBe(true);
});

test("the context ring shows the share of the window in use and names it for screen readers", async () => {
  const app = await open("./Extras.fixture.tsx", VIEW);
  await app.waitFor("id:composer-context");
  expect(app.shows("text:42%")).toBe(true);
  expect(app.accessibility("id:composer-context")?.label).toBe("Context 42% (84,000 / 200,000)");
  const full = await open("./Extras.fixture.tsx", { ...VIEW, storage: { scenario: "full" } });
  await full.waitFor("text:95%");
});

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
