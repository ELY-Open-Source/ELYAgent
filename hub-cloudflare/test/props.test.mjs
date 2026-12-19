import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import test from "node:test";

import { formatCode, normalizeCode, randomCode, sha256Hex } from "../src/crypto.ts";
import { decodeUplinkMessage, encodeBinary, encodeClose, encodeOpen, encodeText } from "../src/wire.ts";

/** Seeded generator (mulberry32), so a failure names the seed that made it. */
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n) => Math.floor(next() * n) };
}

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const plain = (frame) => (frame === null ? null : frame.kind === "binary" ? { ...frame, data: hex(frame.data) } : frame);

test("I46, I51: the hub's decoder and code normalizer agree with Core on every case of the corpus Core writes (`cargo test`, core/src/link/props.rs), but the keepalive pong only Core takes", () => {
  const corpus = JSON.parse(fs.readFileSync(new URL("./corpus.json", import.meta.url), "utf8"));
  assert.ok(corpus.length >= 1200, `corpus has ${corpus.length} cases`);
  assert.ok(corpus.some((c) => c.rust?.kind === "pong"), "the corpus has no bare pong");
  for (const c of corpus) {
    if ("text" in c) {
      const want = c.rust?.kind === "pong" ? null : c.rust;
      assert.deepEqual(plain(decodeUplinkMessage(c.text)), want, JSON.stringify(c.text));
    } else if ("bin" in c) {
      const bytes = Buffer.from(c.bin, "hex");
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
      assert.deepEqual(plain(decodeUplinkMessage(buf)), c.rust, c.bin);
    } else {
      assert.equal(normalizeCode(c.code), c.rust, JSON.stringify(c.code));
    }
  }
});

test("I46: the hub's decoder inverts each of its encoders for random valid ids and payloads", () => {
  const ID = "ABCXYZabcxyz0189_-";
  for (let seed = 1; seed <= 500; seed++) {
    const r = rng(seed);
    const id = Array.from({ length: 1 + r.int(64) }, () => ID[r.int(ID.length)]).join("");
    const text = Array.from({ length: r.int(40) }, () => String.fromCodePoint([0x0a, 0x20 + r.int(90), 0xe9, 0xfeff, 0x1f600][r.int(5)])).join("");
    const data = Uint8Array.from({ length: r.int(40) }, () => r.int(256));
    const at = `seed ${seed}: ${JSON.stringify(id)}`;
    assert.deepEqual(decodeUplinkMessage(encodeOpen(id)), { kind: "open", connId: id }, at);
    assert.deepEqual(decodeUplinkMessage(encodeClose(id)), { kind: "close", connId: id }, at);
    assert.deepEqual(decodeUplinkMessage(encodeText(id, text)), { kind: "text", connId: id, data: text }, at);
    const bin = encodeBinary(id, data);
    assert.deepEqual(plain(decodeUplinkMessage(bin.buffer.slice(0))), { kind: "binary", connId: id, data: hex(data) }, at);
  }
});

test("I51: pairing codes are 8 symbols of the 32-symbol alphabet and come back from every case, space and dash form", () => {
  const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  for (let seed = 1; seed <= 2000; seed++) {
    const r = rng(seed);
    const code = randomCode();
    assert.match(code, /^[23456789A-HJ-NP-Z]{8}$/);
    const typed = [...formatCode(code)].map((c) => (r.int(2) ? c.toLowerCase() : c) + [" ", "", "-", "\t"][r.int(4)]).join("");
    assert.equal(normalizeCode(typed), code, `seed ${seed}: ${JSON.stringify(typed)}`);
    assert.equal(normalizeCode(code.slice(0, 7) + ALPHABET[r.int(32)] + ALPHABET[r.int(32)]), null, `seed ${seed}: nine symbols`);
  }
});

test("I51: a token's hash is SHA-256 of its UTF-8, as node computes it, for random tokens", async () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = rng(seed);
    const token = Array.from({ length: r.int(64) }, () => String.fromCharCode([0x41 + r.int(26), 0xe9, 0xd83d, 0xde00, 0x2d][r.int(5)])).join("");
    assert.equal(await sha256Hex(token), createHash("sha256").update(token, "utf8").digest("hex"), `seed ${seed}`);
  }
});
