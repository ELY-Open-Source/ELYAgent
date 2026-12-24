import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { generateCode, HUB_DIR, isTempPrefix, makeTempDir, removeTempDir, startWrangler } from "./helpers.mjs";

const TMP = path.join(fs.realpathSync(path.resolve(HUB_DIR, "..")), ".tmp");

test("I51 (B092), I72 (B091): in one window, over 4 seeded orders of good, wrong, used and malformed pairings, the first 10 wrong or used codes get 401, every good, wrong or used one after them 429, and each kind of malformed pairing 400 before and after; Wrangler writes its logs and registry in the run's folder", async () => {
  const seen = {};
  // The model's kinds in the order a run meets them: 4 runs, each with its failures spread between other calls.
  const kinds = ["good", "wrong", "used", "bad code", "bad kind", "blank name", "no JSON"];
  const run = async (seed) => {
    let a = seed * 0x9e3779b1;
    const pick = (n) => {
      a = Math.imul(a ^ (a >>> 15), 0x2c1b3c6d) + 0x6d2b79f5;
      return ((a ^ (a >>> 13)) >>> 0) % n;
    };
    const secret = `limits-${seed}`;
    const persistDir = makeTempDir("hub-limits-");
    let server;
    try {
      server = await startWrangler({ secret, persistDir });
      const start = Date.now();
      const post = async (body) => {
        const res = await fetch(`${server.baseUrl}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
        await res.text();
        return [res.status, res.headers.get("retry-after")];
      };
      const pair = (code, more) => post({ code, kind: "device", name: "Phone", ...more });
      let failures = 0;
      let used = null;
      for (let step = 0; step < 34 || failures < 10; step++) {
        const kind = kinds[pick(kinds.length + 3) % kinds.length];
        if (kind === "used" && !used) continue;
        const { code } = kind === "good" || kind.startsWith("bad k") || kind === "blank name" ? await generateCode(server.baseUrl, secret) : { code: "22222222" };
        const asked = { good: () => pair(code), wrong: () => pair(code), used: () => pair(used), "bad code": () => pair("0O1"), "bad kind": () => pair(code, { kind: "hub" }), "blank name": () => pair(code, { name: " " }), "no JSON": () => post("{") };
        const limited = failures >= 10;
        const want = { good: limited ? 429 : 200, wrong: limited ? 429 : 401, used: limited ? 429 : 401 }[kind] ?? 400;
        const got = await asked[kind]();
        assert.deepEqual(got, [want, want === 429 ? "60" : null], `seed ${seed}, step ${step}: ${kind} after ${failures} failures`);
        if (want === 401) failures += 1;
        if (want === 200) used = code;
        const met = `${kind} ${want} ${limited ? "after" : "before"}`;
        seen[met] = (seen[met] ?? 0) + 1;
      }
      assert.ok(Date.now() - start < 55_000, "the run outlived the window; the machine is too busy for this test");
      await server.stop();
      const logs = fs.readdirSync(path.join(persistDir, "logs"));
      assert.ok(logs.length > 0, "Wrangler left no log in the run's folder");
      assert.ok(fs.existsSync(path.join(persistDir, "registry")), "Wrangler kept its registry elsewhere");
    } finally {
      await server?.stop();
      removeTempDir(persistDir);
    }
  };
  await Promise.all([1, 2].map(run));
  await Promise.all([3, 4].map(run));
  const all = ["good 200 before", "wrong 401 before", "used 401 before", ...["good", "wrong", "used"].map((k) => `${k} 429 after`), ...["bad code", "bad kind", "blank name", "no JSON"].flatMap((k) => [`${k} 400 before`, `${k} 400 after`])];
  assert.deepEqual(Object.keys(seen).sort(), all.sort(), JSON.stringify(seen));
});

test("I101: of 40 wrong codes sent at once in one window, after none and after 7 earlier ones, exactly as many are tried as bring the failures to 10, and the rest get 429", async () => {
  const secret = "limits-burst";
  for (const earlier of [0, 7]) {
    const persistDir = makeTempDir("hub-limits-burst-");
    let server;
    try {
      server = await startWrangler({ secret, persistDir });
      const start = Date.now();
      const pair = async (code) => {
        const res = await fetch(`${server.baseUrl}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, kind: "device", name: "Phone" }) });
        await res.text();
        return res.status;
      };
      for (let i = 0; i < earlier; i++) assert.equal(await pair("22222222"), 401);
      const burst = await Promise.all(Array.from({ length: 40 }, () => pair("33333333")));
      const count = (status) => burst.filter((s) => s === status).length;
      assert.ok(Date.now() - start < 55_000, "the burst outlived the window; the machine is too busy for this test");
      assert.deepEqual([count(401), count(429)], [10 - earlier, 30 + earlier], `after ${earlier} failures: ${burst}`);
    } finally {
      await server?.stop();
      removeTempDir(persistDir);
    }
  }
});

test("I72 (B090), exhaustive over all single UTF-16 code units and five folders that lead elsewhere: the name given for a test folder holds letters, digits, _ and - only, the folder made is a new empty one directly under the repository's .tmp, and none of the five is served from or removed", async () => {
  const repo = path.dirname(TMP);
  // Only the rule is asked about names that lead elsewhere, so that a broken one makes nothing outside .tmp.
  for (const prefix of ["", ".", "..", "../out-", "..\\out-", "a/out-", "a\\out-", "/out-", "C:out-", path.join(repo, "out-"), "a..", "a\n", "a\0", undefined, null, 5, ["a"], "\u{1F600}", "a\u{20BB7}", "\u{10FFFF}a"]) {
    assert.equal(isTempPrefix(prefix), false, JSON.stringify(prefix));
  }
  for (let c = 0; c < 0x10000; c++) {
    const char = String.fromCharCode(c);
    const plain = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-".includes(char);
    for (const prefix of [char, `a${char}`, `${char}a`]) assert.equal(isTempPrefix(prefix), plain, JSON.stringify(prefix));
  }
  // A space is refused too and leads nowhere, so this shows the folder's maker asks the rule.
  assert.throws(() => makeTempDir("hub limits"), /not a temp dir's name/);
  const made = makeTempDir("hub-limits-name-");
  assert.equal(path.dirname(made), TMP);
  assert.ok(!fs.lstatSync(made).isSymbolicLink() && fs.readdirSync(made).length === 0);
  const nested = path.join(made, "nested");
  fs.mkdirSync(nested);
  const link = `${made}-link`;
  fs.symlinkSync(HUB_DIR, link, process.platform === "win32" ? "junction" : "dir");
  try {
    for (const dir of [HUB_DIR, repo, TMP, nested, link]) {
      await assert.rejects(startWrangler({ secret: "s", persistDir: dir }), /outside \.tmp/, dir);
      assert.throws(() => removeTempDir(dir), /outside \.tmp|symlink/, dir);
    }
    assert.ok(fs.existsSync(nested) && fs.existsSync(path.join(HUB_DIR, "package.json")));
  } finally {
    fs.rmSync(link, { recursive: false, force: true });
    removeTempDir(made);
  }
  assert.ok(!fs.existsSync(made));
});
