import assert from "node:assert/strict";
import test from "node:test";
import { WebSocket as WsClient } from "ws";

import { decodeUplinkMessage, encodeText } from "../src/wire.ts";
import { makeTempDir, pairPrincipal, removeTempDir, startWrangler } from "./helpers.mjs";

test("e2e: Acceptance 20 simulated day on local wrangler dev (3 machines, 2 watched sessions x 8h) stays <= 30% of 100,000 free-tier requests", async () => {
  const secret = "sim-day-secret-0123456789abcdef";
  const persistDir = makeTempDir("hub-day-");
  const server = await startWrangler({ secret, persistDir });
  try {
    const m1 = await pairPrincipal(server.baseUrl, secret, "machine", "RaidenMei");
    const m2 = await pairPrincipal(server.baseUrl, secret, "machine", "MacBook");
    const m3 = await pairPrincipal(server.baseUrl, secret, "machine", "Omarchy");
    const phone = await pairPrincipal(server.baseUrl, secret, "device", "iPhone");

    const openRaw = (url, token) =>
      new Promise((resolve, reject) => {
        const ws = new WsClient(url, { headers: { Authorization: `Bearer ${token}` } });
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });
    const onceText = (ws) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("ws text timeout")), 10_000);
        ws.once("message", (data) => {
          clearTimeout(t);
          resolve(data.toString("utf8"));
        });
      });

    const up1 = await openRaw(`${server.wsUrl}/api/uplink`, m1.token);
    const up2 = await openRaw(`${server.wsUrl}/api/uplink`, m2.token);
    const up3 = await openRaw(`${server.wsUrl}/api/uplink`, m3.token);

    const open1P = onceText(up1);
    const watch1 = await openRaw(`${server.wsUrl}/api/m/${m1.id}`, phone.token);
    const c1 = decodeUplinkMessage(await open1P).connId;
    const open2P = onceText(up2);
    const watch2 = await openRaw(`${server.wsUrl}/api/m/${m2.id}`, m3.token);
    const c2 = decodeUplinkMessage(await open2P).connId;

    // 96 directory polls across 8h (every 5 min) + 300 auto-response ping/pong keepalives (0 billed WS msgs).
    for (let i = 0; i < 96; i++) {
      const r = await fetch(`${server.baseUrl}/api/machines`, { headers: { Authorization: `Bearer ${phone.token}` } });
      assert.equal(r.status, 200);
      await r.arrayBuffer();
    }
    for (let i = 0; i < 60; i++) {
      const p = Promise.all([onceText(up1), onceText(up2), onceText(up3), onceText(watch1), onceText(watch2)]);
      up1.send("ping");
      up2.send("ping");
      up3.send("ping");
      watch1.send("ping");
      watch2.send("ping");
      assert.deepEqual(await p, ["pong", "pong", "pong", "pong", "pong"]);
    }

    // Worst-case 8h x 2 sessions at 4 frames/s cap: 2 * 8 * 3600 * 4 = 230,400 uplink frames + 1,000 client frames.
    const FRAMES_PER_SESSION = 8 * 3600 * 4;
    const CLIENT_FRAMES = 1000;
    const BATCH = 1000;

    let rxWatch1 = 0;
    let rxWatch2 = 0;
    let rxUp1 = 0;
    let waitBatch = null;
    const checkBatch = () => {
      if (waitBatch && waitBatch.done()) {
        const resolve = waitBatch.resolve;
        waitBatch = null;
        resolve();
      }
    };
    watch1.on("message", () => {
      rxWatch1++;
      checkBatch();
    });
    watch2.on("message", () => {
      rxWatch2++;
      checkBatch();
    });
    up1.on("message", () => {
      rxUp1++;
      checkBatch();
    });

    const awaitTarget = (done) =>
      done()
        ? Promise.resolve()
        : new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`batch timeout w1=${rxWatch1} w2=${rxWatch2} u1=${rxUp1}`)), 30_000);
            waitBatch = {
              done,
              resolve: () => {
                clearTimeout(t);
                resolve();
              },
            };
          });

    const frame1 = encodeText(c1, '{"push":"event","seq":1,"text":"chunk"}');
    const frame2 = encodeText(c2, '{"push":"event","seq":1,"text":"chunk"}');
    for (let sent = 0; sent < FRAMES_PER_SESSION; sent += BATCH) {
      const n = Math.min(BATCH, FRAMES_PER_SESSION - sent);
      const target = sent + n;
      for (let i = 0; i < n; i++) {
        up1.send(frame1);
        up2.send(frame2);
      }
      await awaitTarget(() => rxWatch1 >= target && rxWatch2 >= target);
    }

    const clientPrompt = '{"id":1,"call":"session.send","text":"go"}';
    for (let i = 0; i < CLIENT_FRAMES; i++) {
      watch1.send(clientPrompt);
    }
    await awaitTarget(() => rxUp1 >= CLIENT_FRAMES);

    assert.equal(rxWatch1, FRAMES_PER_SESSION);
    assert.equal(rxWatch2, FRAMES_PER_SESSION);
    assert.equal(rxUp1, CLIENT_FRAMES);

    const closeAll = (sockets) =>
      Promise.all(
        sockets.map(
          (s) =>
            new Promise((resolve) => {
              if (s.readyState === WsClient.CLOSED) return resolve();
              const t = setTimeout(() => {
                s.terminate();
                resolve();
              }, 2000);
              s.once("close", () => {
                clearTimeout(t);
                resolve();
              });
              s.close(1000, "done");
            }),
        ),
      );
    await closeAll([watch1, watch2]);
    await closeAll([up1, up2, up3]);

    await new Promise((r) => setTimeout(r, 200));
    const logText = server.getLogs();
    const matches = [...logText.matchAll(/http_requests=(\d+) ws_messages=(\d+)/g)];
    assert.ok(matches.length > 0, `expected DO stats log line in wrangler output:\n${logText}`);
    const last = matches[matches.length - 1];
    const measuredHttp = Number(last[1]);
    const measuredWs = Number(last[2]);

    const expectedWs = FRAMES_PER_SESSION * 2 + CLIENT_FRAMES;
    assert.equal(measuredWs, expectedWs, `expected exact ws_messages=${expectedWs}, got ${measuredWs} (300 pings must count 0)`);

    const billedRequests = measuredHttp + Math.ceil(measuredWs / 20);
    const FREE_TIER_DAILY_REQUESTS = 100_000;
    const ratio = billedRequests / FREE_TIER_DAILY_REQUESTS;
    assert.ok(
      billedRequests <= FREE_TIER_DAILY_REQUESTS * 0.3,
      `Acceptance 20 exceeded 30%: ${billedRequests} / ${FREE_TIER_DAILY_REQUESTS} (${(ratio * 100).toFixed(2)}%)`,
    );
    console.log(
      `Acceptance 20 full-day measured on local wrangler dev: http=${measuredHttp}, ws=${measuredWs} (0 from 300 pings), billed=${billedRequests}/100000 (${(ratio * 100).toFixed(2)}%)`,
    );
  } finally {
    await server.stop();
    removeTempDir(persistDir);
  }
});
