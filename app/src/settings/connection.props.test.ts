import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { normalizePairingCode } from "./connection";

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const SEPARATORS = [" ", "-", "\t", " - ", "\u3000", "\u0085", "\u00a0", "\u2028"];
const OUTSIDE = ["\ufb00", "\u017f", "\u0131", "\u00df", "\ufeff", "\u180e", "0", "O", "1", "I", "\u00e9", "_", "."];

test("B579 property: a typed code of 5 to 10 alphabet symbols in any case, White_Space or dashes between, and 0 to 2 symbols outside the alphabet normalizes to its symbols exactly when there are 8 and none outside", async () => {
  expect(normalizePairingCode("axe\ufb005nJ")).toBeNull();
  expect(normalizePairingCode("axes\u017f5nJ")).toBeNull();
  await forAll(3000, (rng, log) => {
    const symbols = Array.from({ length: rng.int(5, 10) }, () => rng.pick([...ALPHABET]));
    const pieces = symbols.map((c) => (rng.bool() ? c.toLowerCase() : c));
    const outside = rng.int(0, 2);
    for (let i = 0; i < outside; i++) pieces.splice(rng.int(0, pieces.length), 0, rng.pick(OUTSIDE));
    const typed = pieces.map((p) => (rng.int(0, 2) === 0 ? rng.pick(SEPARATORS) : "") + p).join("") + (rng.bool() ? rng.pick(SEPARATORS) : "");
    log.push(JSON.stringify(typed));
    expect(normalizePairingCode(typed)).toBe(symbols.length === 8 && outside === 0 ? symbols.join("") : null);
  });
});
