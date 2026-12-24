import { expect, open, test } from "nsh/test";
import { tally } from "../tally";

const TEXT = "a @src b @lib";
/** Both ends of each @ word, and a place before and between them. */
const PLACES = [0, 3, 6, 8, 10, 13];
/** Where the @ word at a caret starts: after its @ up to its end. */
const word = (at: number) => (at >= 3 && at <= 6 ? 2 : at >= 10 ? 9 : null);

test("I79 (B508): a file menu closed with Escape stays closed while the caret is in its word, and opens again once the caret has left the word and come back", async () => {
  const met = tally("kept closed within its word", "the other word's menu", "open again on coming back", "no word there");
  const app = await open("./Ops.props.fixture.tsx", { width: 800, height: 900, platform: "windows", reducedMotion: true });
  await app.waitFor("id:composer-input");
  await app.type("id:composer-input", TEXT);
  const shown = () => app.count("id:composer-suggest:file") > 0;
  let cases = 0;
  for (const closed of [3, 13]) for (const first of PLACES) for (const then of PLACES) {
    cases++;
    const what = `closed at ${closed}, then ${first}, then ${then}`;
    await app.host.send("caret", 0);
    await app.host.send("caret", closed);
    expect([what, shown()]).toEqual([what, true]);
    await app.keyboard.press("escape");
    expect([what, shown()]).toEqual([what, false]);
    await app.host.send("caret", first);
    const left = word(first) !== word(closed);
    const now = shown();
    expect([what, now]).toEqual([what, word(first) !== null && left]);
    await app.host.send("caret", then);
    const last = shown();
    expect([what, last]).toEqual([what, word(then) !== null && (left || word(then) !== word(closed))]);
    met.saw("kept closed within its word", !now && !last && word(first) === word(closed) && word(then) === word(closed));
    met.saw("the other word's menu", now);
    met.saw("open again on coming back", last && word(then) === word(closed));
    met.saw("no word there", !last && word(then) === null);
  }
  expect(cases).toBe(2 * 6 * 6);
  met.all();
}, 120_000);
