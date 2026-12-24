import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { WebSocket as WsClient } from "ws";

import {
  formatCode,
  normalizeCode,
  randomCode,
  sha256Hex,
  signAdminCookie,
  timingSafeEqual,
  validMachineId,
  verifyAdminCookie,
} from "../src/crypto.ts";
import {
  decodeUplinkMessage,
  encodeBinary,
  encodeClose,
  encodeOpen,
  encodeText,
  exceedsByteLimit,
  MAX_WS_BYTES,
  utf8ByteLength,
} from "../src/wire.ts";
import {
  connectWs,
  findSqliteFiles,
  generateCode,
  HUB_DIR,
  makeTempDir,
  pairPrincipal,
  removeTempDir,
  startWrangler,
  wsUpgradeStatus,
} from "./helpers.mjs";

test("unit: crypto helpers, pairing code normalization, admin cookie expiry, and uplink wire framing", async () => {
  for (let i = 0; i < 64; i++) {
    const code = randomCode();
    assert.equal(code.length, 8);
    assert.equal(normalizeCode(` ${formatCode(code).toLowerCase()} `), code);
  }
  assert.equal(normalizeCode("1234567"), null);
  assert.equal(normalizeCode("00000000"), null);
  assert.equal(normalizeCode("OOOOLLLL"), null);

  assert.equal(await timingSafeEqual("secret-a", "secret-a"), true);
  assert.equal(await timingSafeEqual("secret-a", "secret-b"), false);
  assert.equal(await timingSafeEqual("short", "much-longer-secret"), false);

  const now = 1_700_000_000_000;
  const cookie = await signAdminCookie("top-secret", now);
  assert.equal(await verifyAdminCookie("top-secret", `ely_hub=${cookie}`, now + 1000), true);
  assert.equal(await verifyAdminCookie("top-secret", `ely_hub=${cookie}`, now + 24 * 60 * 60 * 1000), false);
  assert.equal(await verifyAdminCookie("wrong-secret", `ely_hub=${cookie}`, now + 1000), false);
  assert.equal(await verifyAdminCookie("top-secret", `ely_hub=${cookie.slice(0, -1)}0`, now + 1000), false);

  assert.equal(validMachineId("m_0123456789abcdef"), true);
  for (const bad of ["", ".", "..", "a/b", "a%2fb", "a b", "x".repeat(129)]) {
    assert.equal(validMachineId(bad), false, `expected invalid: ${bad}`);
  }

  assert.deepEqual(decodeUplinkMessage(encodeOpen("c_1")), { kind: "open", connId: "c_1" });
  assert.deepEqual(decodeUplinkMessage(encodeClose("c_1")), { kind: "close", connId: "c_1" });
  const tricky = '{"json":"line1\\n\\"quoted\\"\\nline2","emoji":"🚀"}\nextra';
  assert.deepEqual(decodeUplinkMessage(encodeText("c_abc-1", tricky)), { kind: "text", connId: "c_abc-1", data: tricky });
  assert.deepEqual(decodeUplinkMessage(encodeText("c_empty", "")), { kind: "text", connId: "c_empty", data: "" });

  const bin = new Uint8Array([0, 1, 2, 254, 255]);
  const encodedBin = encodeBinary("c_bin_1", bin);
  const decodedBin = decodeUplinkMessage(encodedBin.buffer.slice(encodedBin.byteOffset, encodedBin.byteOffset + encodedBin.byteLength));
  assert.equal(decodedBin?.kind, "binary");
  assert.equal(decodedBin?.connId, "c_bin_1");
  assert.deepEqual(Array.from(decodedBin?.data ?? []), [0, 1, 2, 254, 255]);

  assert.equal(decodeUplinkMessage("X bad"), null);
  assert.equal(decodeUplinkMessage("M no_newline"), null);
  assert.equal(decodeUplinkMessage("M bad id\npayload"), null);
  assert.equal(decodeUplinkMessage(`M ${"a".repeat(65)}\npayload`), null);
  assert.equal(decodeUplinkMessage(`C ${"a".repeat(65)}`), null);
  assert.equal(decodeUplinkMessage(new Uint8Array([0x41, 0, 1, 65]).buffer), null);

  const enc = new TextEncoder();
  for (const sample of ["", "abc", "café", "中文测试", "🚀✨", "a\uD800b", "\uDC00"]) {
    assert.equal(utf8ByteLength(sample), enc.encode(sample).byteLength, `utf8 length mismatch for ${JSON.stringify(sample)}`);
  }
  assert.equal(exceedsByteLimit("中文", 6), false);
  assert.equal(exceedsByteLimit("中文", 5), true);
  assert.equal(exceedsByteLimit(new Uint8Array(10), 10), false);
  assert.equal(exceedsByteLimit(new Uint8Array(11), 10), true);

  // Temp-dir helpers refuse paths outside .tmp and do not follow nested directory links on removal.
  assert.throws(() => removeTempDir(HUB_DIR), /outside \.tmp/);
  const targetDir = makeTempDir("hub-link-target-");
  const holderDir = makeTempDir("hub-link-holder-");
  try {
    const markerFile = path.join(targetDir, "keep.txt");
    fs.writeFileSync(markerFile, "intact");
    const linkPath = path.join(holderDir, "nested-link");
    fs.symlinkSync(targetDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => removeTempDir(linkPath), /symlink|outside \.tmp/);
    removeTempDir(holderDir);
    assert.equal(fs.readFileSync(markerFile, "utf8"), "intact");
  } finally {
    removeTempDir(holderDir);
    removeTempDir(targetDir);
  }
});

test("e2e: missing HUB_SECRET fails closed with 500 across all routes", async () => {
  const persistDir = makeTempDir("hub-nosecret-");
  const server = await startWrangler({ secret: "", persistDir });
  try {
    assert.equal((await fetch(`${server.baseUrl}/`)).status, 500);
    assert.equal((await fetch(`${server.baseUrl}/api/pair`, { method: "POST", body: "{}" })).status, 500);
    assert.equal((await fetch(`${server.baseUrl}/api/machines`)).status, 500);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/uplink", { Authorization: "Bearer x" }), 500);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/m/m_1", { Authorization: "Bearer x" }), 500);
  } finally {
    await server.stop();
    removeTempDir(persistDir);
  }
});

test("e2e: pairing page, CSRF/Origin rules, 8 MiB relay + oversize isolation, hash-only storage, and Acceptance 19 revocation <= 5s", async () => {
  const secret = "test-hub-secret-9c8f7e6d5b4a3210";
  const persistDir = makeTempDir("hub-e2e-");
  let server = await startWrangler({ secret, persistDir });
  try {
    // 1. Pairing page auth (en & zh-CN), Referrer-Policy, CSRF Origin / Sec-Fetch-Site matrix, cookie login & logout.
    const loginEn = await fetch(`${server.baseUrl}/?lang=en`);
    assert.equal(loginEn.status, 200);
    const loginEnHtml = await loginEn.text();
    assert.ok(loginEnHtml.includes("Ely Hub"));
    assert.ok(loginEnHtml.includes("Hub secret"));
    assert.ok(loginEnHtml.includes("Enter"));
    assert.equal(loginEn.headers.get("x-frame-options"), "DENY");
    assert.equal(loginEn.headers.get("cache-control"), "no-store");
    assert.equal(loginEn.headers.get("referrer-policy"), "same-origin");

    const loginZh = await fetch(`${server.baseUrl}/?lang=zh-CN`);
    const loginZhHtml = await loginZh.text();
    assert.ok(loginZhHtml.includes("Hub 口令"));
    assert.ok(loginZhHtml.includes("进入"));

    const formBody = `action=login&secret=${encodeURIComponent(secret)}`;
    const formType = { "Content-Type": "application/x-www-form-urlencoded" };
    // Rejected CSRF combinations: mismatched Origin, Origin:null without Sec-Fetch-Site, Origin:null cross-site, missing both.
    for (const badHeaders of [
      { Origin: "https://evil.example", ...formType },
      { Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin", ...formType },
      { Origin: "null", ...formType },
      { Origin: "null", "Sec-Fetch-Site": "cross-site", ...formType },
      { ...formType },
    ]) {
      const r = await fetch(`${server.baseUrl}/`, { method: "POST", headers: badHeaders, body: formBody });
      assert.equal(r.status, 403, `expected 403 for headers ${JSON.stringify(badHeaders)}`);
      assert.ok((await r.text()).includes("Cross-site request rejected"));
    }

    // Browser same-origin form POST with Origin:null + Sec-Fetch-Site:same-origin succeeds across login, code, revoke, logout.
    const nullOriginLogin = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      redirect: "manual",
      headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", ...formType },
      body: formBody,
    });
    assert.equal(nullOriginLogin.status, 303);
    const nullCookie = (nullOriginLogin.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(nullCookie.startsWith("ely_hub="));
    const nullOriginCode = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", Cookie: nullCookie, ...formType },
      body: "action=code",
    });
    assert.equal(nullOriginCode.status, 200);
    assert.ok(/data-code="[A-Z2-9]{8}"/.test(await nullOriginCode.text()));
    const cookieJson = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", Cookie: nullCookie, Accept: "application/json", ...formType },
      body: "action=code",
    });
    assert.ok((cookieJson.headers.get("content-type") ?? "").startsWith("text/html"));
    const bearerJson = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, Accept: "application/json", ...formType },
      body: "action=code",
    });
    assert.equal(bearerJson.status, 200);
    const issued = await bearerJson.json();
    assert.ok(/^[A-Z2-9]{8}$/.test(issued.code), JSON.stringify(issued));
    assert.equal(typeof issued.minutes, "number");
    const wrongBearer = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", Accept: "application/json", ...formType },
      body: "action=code",
    });
    assert.equal(wrongBearer.status, 403);
    const nullOriginRevoke = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", Cookie: nullCookie, ...formType },
      body: "action=revoke&id=d_missing",
    });
    assert.equal(nullOriginRevoke.status, 404);
    const nullOriginLogout = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      redirect: "manual",
      headers: { Origin: "null", "Sec-Fetch-Site": "same-origin", Cookie: nullCookie, ...formType },
      body: "action=logout",
    });
    assert.equal(nullOriginLogout.status, 303);

    const badLogin = await fetch(`${server.baseUrl}/?lang=zh-CN`, {
      method: "POST",
      headers: { Origin: server.baseUrl, "Sec-Fetch-Site": "same-origin", ...formType },
      body: "action=login&secret=wrong-secret",
    });
    assert.equal(badLogin.status, 401);
    assert.ok((await badLogin.text()).includes("口令错误"));

    // T209: a form body over 8 KiB is refused whatever its type, also when it comes chunked, without a Content-Length.
    const multipart = `--b\r\nContent-Disposition: form-data; name="action"\r\n\r\nlogin\r\n--b\r\nContent-Disposition: form-data; name="secret"\r\n\r\n${secret}\r\n--b\r\nContent-Disposition: form-data; name="pad"\r\n\r\n${"x".repeat(64 * 1024)}\r\n--b--\r\n`;
    for (const [type, big] of [
      ["multipart/form-data; boundary=b", multipart],
      ["application/x-www-form-urlencoded", `${formBody}&pad=${"x".repeat(64 * 1024)}`],
    ]) {
      const chunked = await fetch(`${server.baseUrl}/`, {
        method: "POST",
        redirect: "manual",
        duplex: "half",
        headers: { Origin: server.baseUrl, "Content-Type": type },
        body: new Blob([big]).stream(),
      });
      assert.equal(chunked.status, 400, type);
      await chunked.body?.cancel();
    }

    const okLogin = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      redirect: "manual",
      headers: { Origin: server.baseUrl, "Sec-Fetch-Site": "same-origin", ...formType },
      body: formBody,
    });
    assert.equal(okLogin.status, 303);
    const setCookie = okLogin.headers.get("set-cookie") ?? "";
    assert.ok(setCookie.includes("ely_hub=") && setCookie.includes("HttpOnly") && setCookie.includes("SameSite=Strict"));
    const cookiePair = setCookie.split(";")[0];

    const authedPage = await fetch(`${server.baseUrl}/?lang=en`, { headers: { Cookie: cookiePair } });
    assert.equal(authedPage.status, 200);
    const authedHtml = await authedPage.text();
    assert.ok(authedHtml.includes("Pairing code") && authedHtml.includes("No paired machines") && authedHtml.includes("No paired devices"));

    const genViaCookie = await fetch(`${server.baseUrl}/?lang=zh-CN`, {
      method: "POST",
      headers: { Origin: server.baseUrl, "Sec-Fetch-Site": "same-origin", Cookie: cookiePair, ...formType },
      body: "action=code",
    });
    assert.equal(genViaCookie.status, 200);
    const genHtml = await genViaCookie.text();
    assert.ok(genHtml.includes("10 分钟内有效"));
    const firstCodeMatch = /data-code="([A-Z2-9]{8})"/.exec(genHtml);
    assert.ok(firstCodeMatch);
    const firstCode = firstCodeMatch[1];

    const logoutRes = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      redirect: "manual",
      headers: { Origin: server.baseUrl, "Sec-Fetch-Site": "same-origin", Cookie: cookiePair, ...formType },
      body: "action=logout",
    });
    assert.equal(logoutRes.status, 303);
    assert.ok((logoutRes.headers.get("set-cookie") ?? "").includes("Max-Age=0"));

    // 2. Pair machines & devices, enforce one-time code use.
    const pairM1Res = await fetch(`${server.baseUrl}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: firstCode, kind: "machine", name: "RaidenMei" }),
    });
    assert.equal(pairM1Res.status, 200);
    const m1 = await pairM1Res.json();
    assert.equal(m1.kind, "machine");
    assert.equal(m1.name, "RaidenMei");
    assert.equal(validMachineId(m1.id), true);
    assert.ok(m1.token.length >= 32);

    const reuseRes = await fetch(`${server.baseUrl}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: firstCode, kind: "device", name: "Replay" }),
    });
    assert.equal(reuseRes.status, 401);

    assert.equal((await fetch(`${server.baseUrl}/api/pair`, { method: "POST", body: "not-json" })).status, 400);
    assert.equal((await fetch(`${server.baseUrl}/api/pair`, { method: "POST", body: "x".repeat(9000) })).status, 413);
    const asMachineOnAdmin = await fetch(`${server.baseUrl}/`, { headers: { Authorization: `Bearer ${m1.token}` } });
    assert.ok((await asMachineOnAdmin.text()).includes("Hub secret"));

    const m2 = await pairPrincipal(server.baseUrl, secret, "machine", "MacBook");
    const d1 = await pairPrincipal(server.baseUrl, secret, "device", "iPhone");
    const d2 = await pairPrincipal(server.baseUrl, secret, "device", "Pixel");
    const { code: toExpireCode } = await generateCode(server.baseUrl, secret);

    // 3. Acceptance 19: unpaired & unauthorized calls are rejected.
    assert.equal((await fetch(`${server.baseUrl}/api/machines`)).status, 401);
    assert.equal((await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: "Bearer bogus-token" } })).status, 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/uplink"), 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/uplink", { Authorization: `Bearer ${d1.token}` }), 403);
    assert.equal(await wsUpgradeStatus(server.baseUrl, `/api/m/${m1.id}`), 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, `/api/m/${m1.id}`, { Authorization: "Bearer bogus" }), 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/m/bad%20id", { Authorization: `Bearer ${d1.token}` }), 400);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/m/local", { Authorization: `Bearer ${d1.token}` }), 404);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/m/m_unknown", { Authorization: `Bearer ${d1.token}` }), 404);
    assert.equal(await wsUpgradeStatus(server.baseUrl, `/api/m/${m1.id}`, { Authorization: `Bearer ${d1.token}` }), 503);
    assert.equal((await fetch(`${server.baseUrl}/api/uplink`, { headers: { Authorization: `Bearer ${m1.token}` } })).status, 426);

    // 4. Directory returns exact Machine[] shape for both machine and device tokens.
    const dirOffline = await (await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: `Bearer ${d1.token}` } })).json();
    assert.deepEqual(dirOffline, [
      { id: m1.id, name: "RaidenMei", online: false },
      { id: m2.id, name: "MacBook", online: false },
    ]);

    // 5. Connect uplinks, verify ping auto-response, bidirectional relay, exact 8 MiB roundtrip, oversize isolation, and cross-machine isolation.
    const up1 = await connectWs(`${server.wsUrl}/api/uplink`, m1.token);
    const up2 = await connectWs(`${server.wsUrl}/api/uplink`, m2.token);

    const dirOnline = await (await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: `Bearer ${m2.token}` } })).json();
    assert.deepEqual(dirOnline, [
      { id: m1.id, name: "RaidenMei", online: true },
      { id: m2.id, name: "MacBook", online: true },
    ]);

    up1.ws.send("ping");
    assert.equal(await up1.nextMessage(), "pong");

    const cli1 = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d1.token);
    const openFrame1 = decodeUplinkMessage(await up1.nextMessage());
    assert.equal(openFrame1?.kind, "open");
    const c1 = openFrame1.connId;

    const cli2 = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d2.token);
    const openFrame2 = decodeUplinkMessage(await up1.nextMessage());
    assert.equal(openFrame2?.kind, "open");
    const c2 = openFrame2.connId;
    assert.notEqual(c1, c2);

    const payloadA = '{"id":1,"call":"session.send","text":"hello \\"world\\"\\n中文"}';
    cli1.ws.send(payloadA);
    assert.deepEqual(decodeUplinkMessage(await up1.nextMessage()), { kind: "text", connId: c1, data: payloadA });
    const replyA = '{"id":1,"ok":{"events":[{"seq":1}]}}';
    up1.ws.send(encodeText(c1, replyA));
    assert.equal(await cli1.nextMessage(), replyA);

    const binReq = new Uint8Array([1, 2, 3, 250, 251, 252]);
    cli2.ws.send(binReq);
    const relayedBin = decodeUplinkMessage(await up1.nextMessage());
    assert.equal(relayedBin?.kind, "binary");
    assert.equal(relayedBin?.connId, c2);
    assert.deepEqual(Array.from(relayedBin.data), Array.from(binReq));
    const binRep = new Uint8Array([9, 8, 7, 6]);
    up1.ws.send(encodeBinary(c2, binRep));
    assert.deepEqual(Array.from(new Uint8Array(await cli2.nextMessage())), Array.from(binRep));

    // Exact 8 MiB text and binary payloads relay cleanly in BOTH directions (including 21-byte uplink envelope overhead).
    const maxText = "a".repeat(MAX_WS_BYTES);
    cli1.ws.send(maxText);
    const relayedMaxText = decodeUplinkMessage(await up1.nextMessage(15_000));
    assert.equal(relayedMaxText?.kind, "text");
    assert.equal(relayedMaxText?.connId, c1);
    assert.equal(relayedMaxText?.data.length, MAX_WS_BYTES);
    up1.ws.send(encodeText(c1, maxText));
    const gotMaxText = await cli1.nextMessage(15_000);
    assert.equal(gotMaxText.length, MAX_WS_BYTES);

    const maxBin = new Uint8Array(MAX_WS_BYTES);
    maxBin[0] = 0x5a;
    maxBin[MAX_WS_BYTES - 1] = 0xa5;
    cli2.ws.send(maxBin);
    const relayedMaxBin = decodeUplinkMessage(await up1.nextMessage(15_000));
    assert.equal(relayedMaxBin?.kind, "binary");
    assert.equal(relayedMaxBin?.connId, c2);
    assert.equal(relayedMaxBin?.data.byteLength, MAX_WS_BYTES);
    assert.equal(relayedMaxBin?.data[0], 0x5a);
    assert.equal(relayedMaxBin?.data[MAX_WS_BYTES - 1], 0xa5);
    up1.ws.send(encodeBinary(c2, maxBin));
    const gotMaxBin = new Uint8Array(await cli2.nextMessage(15_000));
    assert.equal(gotMaxBin.byteLength, MAX_WS_BYTES);
    assert.equal(gotMaxBin[0], 0x5a);
    assert.equal(gotMaxBin[MAX_WS_BYTES - 1], 0xa5);

    // Oversized payloads (> 8 MiB) close ONLY the offending tunnel with 4009 without killing the uplink or sibling tunnels.
    const cliOverClient = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d1.token);
    const cOverClient = decodeUplinkMessage(await up1.nextMessage()).connId;
    cliOverClient.ws.send("b".repeat(MAX_WS_BYTES + 1));
    assert.equal((await cliOverClient.waitClose(5000, "clientOversize")).code, 4009);
    assert.deepEqual(decodeUplinkMessage(await up1.nextMessage()), { kind: "close", connId: cOverClient });

    const cliOverUpText = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d1.token);
    const cOverUpText = decodeUplinkMessage(await up1.nextMessage()).connId;
    cliOverUpText.ws.send("init");
    assert.equal(decodeUplinkMessage(await up1.nextMessage())?.kind, "text");
    up1.ws.send(encodeText(cOverUpText, "c".repeat(MAX_WS_BYTES + 1)));
    assert.equal((await cliOverUpText.waitClose(5000, "uplinkTextOversize")).code, 4009);
    assert.deepEqual(decodeUplinkMessage(await up1.nextMessage()), { kind: "close", connId: cOverUpText });

    const cliOverUpBin = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d2.token);
    const cOverUpBin = decodeUplinkMessage(await up1.nextMessage()).connId;
    cliOverUpBin.ws.send("init");
    assert.equal(decodeUplinkMessage(await up1.nextMessage())?.kind, "text");
    up1.ws.send(encodeBinary(cOverUpBin, new Uint8Array(MAX_WS_BYTES + 1024)));
    assert.equal((await cliOverUpBin.waitClose(5000, "uplinkBinOversize")).code, 4009);
    assert.deepEqual(decodeUplinkMessage(await up1.nextMessage()), { kind: "close", connId: cOverUpBin });

    // Cross-machine isolation + verify sibling tunnels c1/c2 and uplink up1 stayed alive after oversize rejections.
    up2.ws.send(encodeText(c1, "spoofed-from-m2"));
    up2.ws.send(encodeClose(c1));
    const marker = '{"seq":99}';
    up1.ws.send(encodeText(c1, marker));
    assert.equal(await cli1.nextMessage(), marker);

    // 6. Uplink replacement closes old uplink & clients cleanly and isolates new clients.
    const up1New = await connectWs(`${server.wsUrl}/api/uplink`, m1.token);
    const [oldUpClose, oldCli1Close, oldCli2Close] = await Promise.all([
      up1.waitClose(5000, "oldUp1"),
      cli1.waitClose(5000, "oldCli1"),
      cli2.waitClose(5000, "oldCli2"),
    ]);
    assert.equal(oldUpClose.code, 1000);
    assert.equal(oldCli1Close.code, 4003);
    assert.equal(oldCli2Close.code, 4003);

    // Connect active device d1, keepalive-only device dPing, active device d2, and zero-frame silent device dIdle.
    const cli1Fresh = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d1.token);
    const openFresh = decodeUplinkMessage(await up1New.nextMessage());
    assert.equal(openFresh?.kind, "open");
    cli1Fresh.ws.send('{"id":1,"call":"sessions.list"}');
    assert.deepEqual(decodeUplinkMessage(await up1New.nextMessage()), {
      kind: "text",
      connId: openFresh.connId,
      data: '{"id":1,"call":"sessions.list"}',
    });

    const dPing = await pairPrincipal(server.baseUrl, secret, "device", "PingPhone");
    const cliPing = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, dPing.token);
    const openPing = decodeUplinkMessage(await up1New.nextMessage());
    assert.equal(openPing?.kind, "open");
    cliPing.ws.send("ping");
    assert.equal(await cliPing.nextMessage(), "pong");

    const cli2Fresh = await connectWs(`${server.wsUrl}/api/m/${m1.id}`, d2.token);
    const openFresh2 = decodeUplinkMessage(await up1New.nextMessage());
    assert.equal(openFresh2?.kind, "open");
    cli2Fresh.ws.send('{"id":1,"call":"sessions.list"}');
    assert.deepEqual(decodeUplinkMessage(await up1New.nextMessage()), {
      kind: "text",
      connId: openFresh2.connId,
      data: '{"id":1,"call":"sessions.list"}',
    });
    up1New.ws.send(encodeText(openFresh2.connId, '{"id":1,"ok":[]}'));
    assert.equal(await cli2Fresh.nextMessage(), '{"id":1,"ok":[]}');

    // 7. Acceptance 19: revoking keepalive-only dPing and active d1 fully closes both sockets (readyState === CLOSED, code 4001) in <= 5s.
    const tRevokePing = Date.now();
    const revokePing = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, ...formType },
      body: `action=revoke&id=${encodeURIComponent(dPing.id)}`,
    });
    assert.equal(revokePing.status, 200);
    const pingClose = await cliPing.waitClose(5000, "dPingRevoke");
    assert.equal(pingClose.code, 4001);
    assert.equal(cliPing.ws.readyState, WebSocket.CLOSED);
    assert.ok(pingClose.at - tRevokePing < 5000, `keepalive-only revoke took ${pingClose.at - tRevokePing}ms`);
    assert.deepEqual(decodeUplinkMessage(await up1New.nextMessage()), { kind: "close", connId: openPing.connId });

    const tRevokeDev = Date.now();
    const revokeD1 = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, ...formType },
      body: `action=revoke&id=${encodeURIComponent(d1.id)}`,
    });
    assert.equal(revokeD1.status, 200);
    const d1Close = await cli1Fresh.waitClose(5000, "d1Revoke");
    assert.equal(d1Close.code, 4001);
    assert.equal(cli1Fresh.ws.readyState, WebSocket.CLOSED);
    assert.ok(d1Close.at - tRevokeDev < 5000, `device revoke took ${d1Close.at - tRevokeDev}ms`);
    assert.deepEqual(decodeUplinkMessage(await up1New.nextMessage()), { kind: "close", connId: openFresh.connId });
    assert.equal((await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: `Bearer ${d1.token}` } })).status, 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, `/api/m/${m1.id}`, { Authorization: `Bearer ${d1.token}` }), 401);

    // Zero-frame silent device: DO closes socket and blocks post-revoke data immediately (workerd #7566/#8185 omits TCP FIN until 30s on 0-frame hibernated sockets).
    const dIdle = await pairPrincipal(server.baseUrl, secret, "device", "IdlePhone");
    const idleWs = new WsClient(`${server.wsUrl}/api/m/${m1.id}`, { headers: { Authorization: `Bearer ${dIdle.token}` } });
    await new Promise((r, rej) => {
      idleWs.once("open", r);
      idleWs.once("error", rej);
    });
    const openIdle = decodeUplinkMessage(await up1New.nextMessage());
    assert.equal(openIdle?.kind, "open");
    let idleRxAfterRevoke = 0;
    idleWs.on("message", () => {
      idleRxAfterRevoke++;
    });
    const idleCloseFrame = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for wire close frame")), 5000);
      const done = (code) => {
        clearTimeout(t);
        resolve({ code, at: Date.now() });
      };
      idleWs.once("close", (code) => done(code));
      idleWs._socket.on("data", (buf) => {
        if (buf.length >= 4 && buf[0] === 0x88 && buf.readUInt16BE(2) === 4001) done(4001);
      });
    });
    const tRevokeIdle = Date.now();
    const revokeIdle = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, ...formType },
      body: `action=revoke&id=${encodeURIComponent(dIdle.id)}`,
    });
    assert.equal(revokeIdle.status, 200);
    const idleWire = await idleCloseFrame;
    assert.equal(idleWire.code, 4001);
    assert.ok(idleWire.at - tRevokeIdle < 5000);
    assert.deepEqual(decodeUplinkMessage(await up1New.nextMessage()), { kind: "close", connId: openIdle.connId });
    assert.notEqual(idleWs.readyState, WsClient.OPEN);
    up1New.ws.send(encodeText(openIdle.connId, '{"secret":"must-not-deliver"}'));
    up1New.ws.send(encodeText(openFresh2.connId, '{"probe":"after-idle-revoke"}'));
    assert.equal(await cli2Fresh.nextMessage(), '{"probe":"after-idle-revoke"}');
    assert.equal(idleRxAfterRevoke, 0);
    assert.equal((await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: `Bearer ${dIdle.token}` } })).status, 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, `/api/m/${m1.id}`, { Authorization: `Bearer ${dIdle.token}` }), 401);
    idleWs.terminate();

    const revokeAgain = await fetch(`${server.baseUrl}/?lang=en`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, ...formType },
      body: `action=revoke&id=${encodeURIComponent(d1.id)}`,
    });
    assert.equal(revokeAgain.status, 404);
    assert.ok((await revokeAgain.text()).includes("Entry not found or already revoked"));

    // 8. Acceptance 19: revoking machine m1 fully closes both its uplink and attached client cli2Fresh in <= 5s.
    const tRevokeMach = Date.now();
    const revokeM1 = await fetch(`${server.baseUrl}/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, ...formType },
      body: `action=revoke&id=${encodeURIComponent(m1.id)}`,
    });
    assert.equal(revokeM1.status, 200);
    const [up1Close, cli2Close] = await Promise.all([up1New.waitClose(5000, "m1RevokeUp"), cli2Fresh.waitClose(5000, "m1RevokeCli")]);
    assert.equal(up1Close.code, 4001);
    assert.equal(cli2Close.code, 4001);
    assert.equal(up1New.ws.readyState, WebSocket.CLOSED);
    assert.equal(cli2Fresh.ws.readyState, WebSocket.CLOSED);
    assert.ok(Math.max(up1Close.at, cli2Close.at) - tRevokeMach < 5000);
    assert.equal(await wsUpgradeStatus(server.baseUrl, "/api/uplink", { Authorization: `Bearer ${m1.token}` }), 401);
    assert.equal(await wsUpgradeStatus(server.baseUrl, `/api/m/${m1.id}`, { Authorization: `Bearer ${d2.token}` }), 404);

    const dirAfterRevoke = await (await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: `Bearer ${d2.token}` } })).json();
    assert.deepEqual(dirAfterRevoke, [{ id: m2.id, name: "MacBook", online: true }]);

    up2.close();
    await up2.waitClose(5000, "up2End");

    // 9. Inspect persisted SQLite DB: tokens & codes are SHA-256 hashed only, TTL is 10 min, and expired codes fail after restart.
    await server.stop();
    const dbs = findSqliteFiles(persistDir);
    assert.ok(dbs.length >= 1, "expected persisted DO sqlite database");
    let foundTables = false;
    const m1TokenHash = await sha256Hex(m1.token);
    const expireCodeHash = await sha256Hex(toExpireCode);
    for (const dbPath of dbs) {
      const rawBytes = fs.readFileSync(dbPath);
      assert.equal(rawBytes.includes(Buffer.from(m1.token)), false, "plaintext machine token must not be stored");
      assert.equal(rawBytes.includes(Buffer.from(d1.token)), false, "plaintext device token must not be stored");
      assert.equal(rawBytes.includes(Buffer.from(firstCode)), false, "plaintext pairing code must not be stored");
      assert.equal(rawBytes.includes(Buffer.from(toExpireCode)), false, "plaintext unused code must not be stored");

      const db = new DatabaseSync(dbPath);
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
        if (!tables.includes("principals")) continue;
        foundTables = true;
        const pRow = db.prepare("SELECT token_hash FROM principals WHERE id = ?").get(m1.id);
        assert.equal(pRow.token_hash, m1TokenHash);
        const cRow = db.prepare("SELECT created_at, expires_at FROM pairing_codes WHERE code_hash = ?").get(expireCodeHash);
        assert.ok(cRow);
        assert.equal(cRow.expires_at - cRow.created_at, 10 * 60 * 1000);
        db.prepare("UPDATE pairing_codes SET expires_at = ? WHERE code_hash = ?").run(Date.now() - 1000, expireCodeHash);
      } finally {
        db.close();
      }
    }
    assert.equal(foundTables, true);

    server = await startWrangler({ secret, persistDir });
    const expiredRes = await fetch(`${server.baseUrl}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: toExpireCode, kind: "device", name: "LatePhone" }),
    });
    assert.equal(expiredRes.status, 401);
  } finally {
    await server.stop();
    removeTempDir(persistDir);
  }
});

test("e2e: pairing rate limit returns 429 on 11th failure within its own 60s window", async () => {
  const secret = "rate-limit-secret-0123456789abcdef";
  const persistDir = makeTempDir("hub-ratelimit-");
  const server = await startWrangler({ secret, persistDir });
  try {
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${server.baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "22222222", kind: "device", name: `Try${i}` }),
      });
      assert.equal(r.status, 401, `attempt ${i + 1} should return 401`);
    }
    const limited = await fetch(`${server.baseUrl}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "22222222", kind: "device", name: "Blocked" }),
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
  } finally {
    await server.stop();
    removeTempDir(persistDir);
  }
});
