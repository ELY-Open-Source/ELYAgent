import { expect, open, test, type App } from "nsh/test";
import { checked } from "../net/shapes";
import { forAll } from "../prop";
import type { Question } from "../protocol/Question";
import type { Ask } from "./Approval";
import { answersOf, complete, filled, toggle, type Form } from "./Questions";

const VIEW = { width: 960, height: 900, platform: "windows" } as const;
const DECLINE = [{ id: "decline", name: "Decline", kind: "reject_once" as const }];
const color: Question = { id: "color", kind: "single", text: "Which color?", options: [{ value: "r", label: "Red" }, { value: "b", label: "Blue", description: "Like the sea" }], custom: true, required: true };
const ask = (questions: Question[], title = "Set up the page"): Ask => ({ id: "f", request: { tool: { id: "t", title, kind: "other" }, options: DECLINE, questions } });

/** Presses a key of the request once it can be: a request just shown takes no answer. */
const tap = async (app: App, what: string) => {
  await app.waitUntil(() => app.enabled(what));
  await app.press(what);
};

test("T229 property: whatever is pressed and written, each answer names only its question's options in their order and words the user left on, a question without one is left out, and the form is complete iff every required one is there", async () => {
  const seen = { "left out": 0, picked: 0, "own words": 0, complete: 0, incomplete: 0 };
  await forAll(500, (rng) => {
    const questions = Array.from({ length: rng.int(1, 4) }, (_, i): Question => {
      const kind = rng.pick(["single", "multi", "text"] as const);
      return { id: `q${i}`, kind, text: `Question ${i}`, required: rng.bool(), ...(kind === "text" ? {} : { custom: rng.bool(), options: Array.from({ length: rng.int(1, 4) }, (_, k) => ({ value: `v${k}`, label: `Label ${k}` })) }) };
    });
    let form: Form = {};
    /** What each question holds, kept apart from the form. */
    const model = new Map(questions.map((q) => [q.id, { on: new Set<string>(), own: false, text: "" }]));
    for (let step = rng.int(0, 12); step > 0; step--) {
      const q = rng.pick(questions);
      const m = model.get(q.id)!;
      if (q.kind === "text" || (m.own && rng.bool())) {
        m.text = rng.pick(["", "  ", "words", "two words"]);
        form = { ...form, [q.id]: { ...filled(form, q.id), text: m.text } };
        continue;
      }
      const value = q.custom && rng.int(0, 3) === 0 ? null : rng.pick(q.options!).value;
      form = toggle(form, q, value);
      if (q.kind === "single") [m.on, m.own] = value === null ? [new Set(), true] : [new Set([value]), false];
      else if (value === null) m.own = !m.own;
      else if (!m.on.delete(value)) m.on.add(value);
    }
    const want = questions.flatMap((q) => {
      const m = model.get(q.id)!;
      const picked = [...m.on].sort();
      const text = (q.kind === "text" || m.own) && m.text.trim() ? m.text : null;
      return picked.length || text !== null ? [{ id: q.id, ...(picked.length ? { picked } : {}), ...(text !== null ? { text } : {}) }] : [];
    });
    expect(answersOf(questions, form)).toEqual(want);
    const all = questions.every((q) => !q.required || want.some((a) => a.id === q.id));
    expect(complete(questions, form)).toBe(all);
    if (want.length < questions.length) seen["left out"]++;
    if (want.some((a) => a.picked)) seen.picked++;
    if (want.some((a) => a.text)) seen["own words"]++;
    seen[all ? "complete" : "incomplete"]++;
  });
  for (const [name, n] of Object.entries(seen)) expect([name, n > 20]).toEqual([name, true]);
});

test("T229: an agent's form shows its questions above the input card; Submit waits for the required ones and sends what was picked and written, Skip declines", async () => {
  const form = [color, { id: "parts", kind: "multi" as const, header: "Parts", text: "Which parts?", options: [{ value: "h", label: "Header" }, { value: "f", label: "Footer" }] }, { id: "key", kind: "text" as const, text: "A key?", secret: true }];
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("asks", [ask(form)]);
  await app.waitFor("id:question-submit");
  expect([app.shows("text:Set up the page"), app.shows("text:Like the sea"), app.shows("text:Parts"), app.count("id:question:parts"), app.count("id:approval-option:decline"), app.shows("id:composer-card")]).toEqual([true, true, true, 0, 0, true]);
  expect(app.enabled("id:question-submit")).toBe(false);
  await app.press("id:question-tab:parts");
  await tap(app, "id:question-option:parts:f");
  await tap(app, "id:question-option:parts:h");
  expect(app.enabled("id:question-submit")).toBe(false);
  await app.press("id:question-tab:color");
  await tap(app, "id:question-own:color");
  await app.waitFor("id:question-text:color");
  await app.type("id:question-text:color", "Green");
  await app.press("id:question-tab:key");
  await app.type("id:question-text:key", "s3cret");
  expect(app.texts().some((x) => x.includes("s3cret"))).toBe(false);
  // Another session and back: what was filled in is still there.
  await app.press("id:other-session");
  await app.press("id:first-session");
  expect(app.value("id:question-text:color")).toBe("Green");
  await tap(app, "id:question-submit");
  await app.waitFor('text:gave:f:accept:[{"id":"color","text":"Green"},{"id":"parts","picked":["h","f"]},{"id":"key","text":"s3cret"}]');
  const skip = await open("./Approval.fixture.tsx", VIEW);
  await skip.host.send("asks", [ask(form)]);
  await skip.waitFor("id:question-skip");
  await tap(skip, "id:question-skip");
  await skip.waitFor("text:chose:f:decline");
});

test("T229: a form of one question shows its words once, and number keys mark its options without sending", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("asks", [ask([color], color.text)]);
  await app.waitFor("id:question-option:color:b");
  expect(app.count(`text:${color.text}`)).toBe(1);
  await app.wait(600);
  await app.keyboard.press("2");
  await app.waitUntil(() => app.enabled("id:question-submit"));
  expect(app.shows("text:-")).toBe(true);
  await tap(app, "id:question-submit");
  await app.waitFor('text:gave:f:accept:[{"id":"color","picked":["b"]}]');
});

test("T229: a long form scrolls and keeps Submit in reach, on a phone too", async () => {
  const many = Array.from({ length: 8 }, (_, i): Question => ({ ...color, id: `c${i}`, text: `Question ${i}`, options: Array.from({ length: 20 }, (_, k) => ({ value: `v${k}`, label: `Option ${k}` })) }));
  for (const view of [VIEW, { width: 320, height: 844, platform: "ios" as const }]) {
    const app = await open("./Approval.fixture.tsx", { ...view, height: 700 });
    await app.host.send("asks", [ask(many)]);
    await app.waitFor("id:question-submit");
    await app.wait(100);
    const [card, submit, body] = ["approval", "question-submit", "approval-body"].map((id) => app.layout(`id:${id}`)!);
    expect([submit.clipped, submit.y + submit.height <= card.y + card.height, body.height > 100]).toEqual([false, true, true]);
    for (const q of many) {
      const tab = app.layout(`id:question-tab:${q.id}`)!;
      expect([q.id, tab.x >= card.x, tab.x + tab.width <= card.x + card.width]).toEqual([q.id, true, true]);
    }
  }
});

test("T229: in a form of several questions number keys mark the one that shows, a picked single choice goes on to the next, arrows go back and forth, the last number is the user's own words and takes the caret", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("asks", [ask([color, { ...color, id: "second", text: "And the edge?", kind: "multi" }])]);
  await app.waitFor("id:question:color");
  await app.wait(600);
  await app.keyboard.press("2");
  await app.waitFor("id:question:second");
  await app.keyboard.press("1");
  await app.keyboard.press("2");
  expect(app.count("id:question:second")).toBe(1);
  await app.keyboard.press("left");
  await app.waitFor("id:question:color");
  await app.keyboard.press("right");
  await app.waitFor("id:question:second");
  await app.keyboard.press("3");
  await app.waitFor("id:question-text:second");
  await app.wait(100);
  // Written, not taken as the key of an option.
  await app.keyboard.press("1");
  await app.waitUntil(() => app.value("id:question-text:second") === "1");
  await tap(app, "id:question-submit");
  await app.waitFor('text:gave:f:accept:[{"id":"color","picked":["b"]},{"id":"second","picked":["r","b"],"text":"1"}]');
});

test("T229: a phone numbers a question's options and the user's own words too", async () => {
  const app = await open("./Approval.fixture.tsx", { width: 320, height: 700, platform: "ios" });
  await app.host.send("asks", [ask([color], color.text)]);
  await app.waitFor("id:question-own:color");
  expect(["1", "2", "3"].map((d) => app.shows(`text:${d}`))).toEqual([true, true, true]);
});

/** A request with the option Ely adds for the rest of the session after the agent's own. */
const permit = (kind: string, covers?: string[]) => ({
  id: "p",
  request: { tool: { id: "t", title: "do it", kind }, options: [{ id: "once", name: "Allow", kind: "allow_once" }, { id: "no", name: "Reject", kind: "reject_once" }, { id: "ely:session", name: "raw", kind: "allow_always", scope: "session", ...(covers ? { covers } : {}) }] },
});
const SESSION = "id:approval-option:ely:session";

test("T229: without a list the session option says it covers this folder only, and answers with its own id", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  await app.host.send("asks", [permit("edit")]);
  await app.waitFor("text:Allow for session in this folder");
  expect([app.shows("text:raw"), app.accessibility(SESSION)?.label]).toEqual([false, "Allow for session in this folder"]);
  await tap(app, SESSION);
  await app.waitFor("text:chose:p:ely:session");
});

test("T229: the session option names what it covers, commands in the code font and a host in the text's", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  const font = (what: string) => app.spanStyle(`${SESSION} >> text:${what}`).fontFamily;
  await app.host.send("asks", [permit("execute", ["cargo test", "git status"])]);
  await app.waitFor("text:Allow for session: cargo test, git status");
  expect(app.accessibility(SESSION)?.label).toBe("Allow for session: cargo test, git status");
  const plain = font("Allow for session");
  expect([font("cargo test") === plain, font("git status") === font("cargo test")]).toEqual([false, true]);
  await app.host.send("asks", [permit("fetch", ["docs.rs"])]);
  await app.waitFor("text:Allow for session: docs.rs");
  expect(font("docs.rs")).toBe(plain);
});

for (const [platform, height] of [["windows", 700], ["ios", 700], ["ios", 480]] as const)
  test(`T229: 320 wide and ${height} high on ${platform} a long list wraps whole inside its option, and the numbers and other options, the one that refuses in view, keep their places`, async () => {
    const app = await open("./Approval.fixture.tsx", { width: 320, height, platform });
    const at = (id: string) => app.layout(`id:approval-option:${id}`)!;
    const number = (n: number) => app.layout(`text:${n}`)!;
    await app.host.send("asks", [permit("execute", ["ls"])]);
    await app.waitFor("text:Allow for session: ls");
    const short = [at("once").height, at("no").height, number(1).x, number(2).x, number(2).width, number(3).x];
    const line = at("ely:session").height;
    const many = ["cargo test", "git status", "npm run", "docker compose", `./${"long-script-name-".repeat(4)}.sh`, "kubectl get"];
    await app.host.send("asks", [permit("execute", many)]);
    const said = `Allow for session: ${many.join(", ")}`;
    await app.waitFor(`text:${said}`);
    expect([at("once").height, at("no").height, number(1).x, number(2).x, number(2).width, number(3).x]).toEqual(short);
    const [row, words, card] = [at("ely:session"), app.layout(`text:${said}`)!, app.layout("id:approval")!];
    expect([row.height > line * 2, words.y >= row.y, words.y + words.height <= row.y + row.height, words.x + words.width <= row.x + row.width]).toEqual([true, true, true, true]);
    expect([row.x + row.width <= card.x + card.width, row.y >= at("no").y + at("no").height, card.x + card.width <= 320]).toEqual([true, true, true]);
    const shown = app.layout("id:approval-options")!;
    expect(at("no").y + at("no").height <= shown.y + shown.height).toBe(true);
    expect(app.accessibility(SESSION)?.label).toBe(said);
  });

test("T229: what the session option covers must be a list of names", () => {
  const event = (covers: unknown) => [{ seq: 1, at: 1, type: "permission", id: "p", options: [{ id: "o", name: "n", kind: "allow_always", scope: "session", covers }] }] as never;
  for (const good of [undefined, [], ["git status"]]) checked(event(good));
  for (const bad of [null, "git", [1], [null], {}]) expect(() => checked(event(bad))).toThrow();
});

test("T229: questions whose ids are names every object has are answered like any other", () => {
  const ids = ["constructor", "toString", "__proto__", "hasOwnProperty"];
  const questions = ids.map((id): Question => ({ ...color, id }));
  expect([ids.map((id) => filled({}, id).picked.length), answersOf(questions, {}), complete(questions, {})]).toEqual([[0, 0, 0, 0], [], false]);
  let form: Form = {};
  for (const q of questions) form = toggle(form, q, "b");
  expect(answersOf(questions, form)).toEqual(ids.map((id) => ({ id, picked: ["b"] })));
  expect(complete(questions, form)).toBe(true);
});
