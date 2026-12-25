import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { normalizeHubUrl, normalizePairingCode } from "./connection";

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

test("B767 property: a hub address whose scheme is typed in any case, as a phone's keyboard capitalizes it, is the same address with the scheme in lower case, the rest as typed, and is refused exactly when that one is", async () => {
  await forAll(1000, (rng, log) => {
    const scheme = rng.pick(["http", "https"]);
    const rest = rng.pick(["Hub.example.com", "ely-hub.me.workers.dev/Ely", "127.0.0.1:8787", "localhost:8787", "[::1]:8787", "10.0.0.2", "hub.example.com?a=1", ""]) + rng.pick(["", "/", "//"]);
    const typed = [...scheme].map((c) => (rng.bool() ? c.toUpperCase() : c)).join("");
    log.push(`${typed}://${rest}`);
    const want = normalizeHubUrl(`${scheme}://${rest}`);
    expect(normalizeHubUrl(`${typed}://${rest}`)).toBe(want);
    if (want !== null) expect(want).toBe(`${scheme}://${rest.replace(/\/+$/, "")}`);
  });
});
