import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { formatCode } from "../src/crypto.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HUB_DIR = path.resolve(HERE, "..");
const REPO_ROOT = fs.realpathSync(path.resolve(HUB_DIR, ".."));
const EXPECTED_TMP = path.join(REPO_ROOT, ".tmp");
const WRANGLER_BIN = path.join(HUB_DIR, "node_modules", "wrangler", "bin", "wrangler.js");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function resolveRepoTmp() {
  try {
    fs.mkdirSync(EXPECTED_TMP);
  } catch (e) {
    if (e?.code !== "EEXIST") throw e;
  }
  const real = fs.realpathSync(EXPECTED_TMP);
  if (real !== EXPECTED_TMP) {
    throw new Error(`.tmp resolves outside the repo: ${real}`);
  }
  return real;
}

/** Whether a temp dir may be named after `prefix`: only letters, digits, `_` and `-`, so no name leads elsewhere. */
export const isTempPrefix = (prefix) => typeof prefix === "string" && /^[A-Za-z0-9_-]+$/.test(prefix);

export function makeTempDir(prefix) {
  if (!isTempPrefix(prefix)) throw new Error(`not a temp dir's name: ${JSON.stringify(prefix)}`);
  const tmpReal = resolveRepoTmp();
  const dir = fs.mkdtempSync(path.join(tmpReal, prefix));
  const dirReal = fs.realpathSync(dir);
  if (path.dirname(dirReal) !== tmpReal) {
    throw new Error(`temp dir resolves outside .tmp: ${dirReal}`);
  }
  return dirReal;
}

export function removeTempDir(dir) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing to remove symlink temp dir: ${dir}`);
  }
  const tmpReal = resolveRepoTmp();
  const dirReal = fs.realpathSync(dir);
  if (path.dirname(dirReal) !== tmpReal) {
    throw new Error(`refusing to remove dir outside .tmp: ${dirReal}`);
  }
  fs.rmSync(dirReal, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export async function startWrangler({ secret, persistDir }) {
  const tmpReal = resolveRepoTmp();
  const persistReal = fs.realpathSync(persistDir);
  if (path.dirname(persistReal) !== tmpReal) {
    throw new Error(`persistDir resolves outside .tmp: ${persistReal}`);
  }
  const port = await freePort();
  const inspectorPort = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const args = [
    WRANGLER_BIN,
    "dev",
    "--local",
    "--ip",
    "127.0.0.1",
    "--port",
    String(port),
    "--inspector-port",
    String(inspectorPort),
    "--persist-to",
    persistReal,
    "--log-level",
    "log",
    "--var",
    `HUB_SECRET:${secret ?? ""}`,
  ];
  const proc = spawn(process.execPath, args, {
    cwd: HUB_DIR,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      CI: "1",
      WRANGLER_SEND_METRICS: "false",
      XDG_CONFIG_HOME: path.join(persistReal, "xdg"),
      WRANGLER_LOG_PATH: path.join(persistReal, "logs"),
      WRANGLER_REGISTRY_PATH: path.join(persistReal, "registry"),
    },
  });

  const logs = [];
  const onData = (chunk) => logs.push(chunk.toString("utf8"));
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);

  const deadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`wrangler exited early (${proc.exitCode}):\n${logs.join("")}`);
    }
    try {
      const res = await fetch(`${baseUrl}/`);
      if (res.status >= 200 && res.status < 600) {
        ready = true;
        break;
      }
    } catch {
      // Wait for wrangler dev to listen.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) {
    proc.kill();
    throw new Error(`wrangler did not become ready:\n${logs.join("")}`);
  }

  return {
    baseUrl,
    wsUrl: `ws://127.0.0.1:${port}`,
    getLogs: () => logs.join(""),
    async stop() {
      if (proc.exitCode === null && proc.pid) {
        const exited = new Promise((resolve) => proc.once("exit", resolve));
        if (process.platform === "win32") {
          await new Promise((resolve) => {
            const killer = spawn("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
            killer.once("exit", resolve);
            killer.once("error", resolve);
          });
        } else {
          try {
            process.kill(-proc.pid, "SIGTERM");
          } catch {
            // Process group already exited.
          }
          const t = setTimeout(() => {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              // Process group already exited.
            }
          }, 3000);
          await exited;
          clearTimeout(t);
          return;
        }
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
      }
    },
  };
}

/** Sends a raw HTTP WebSocket upgrade request and returns the HTTP status code when the server rejects upgrade. */
export function wsUpgradeStatus(baseUrl, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, baseUrl);
    const req = http.request({
      host: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });
}

export function connectWs(url, token, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    const ws = new WebSocket(url, { headers });
    ws.binaryType = "arraybuffer";
    const queue = [];
    const waiters = [];
    let closed = null;
    const closeWaiters = [];

    ws.addEventListener("message", (ev) => {
      if (waiters.length > 0) waiters.shift()(ev.data);
      else queue.push(ev.data);
    });
    ws.addEventListener("close", (ev) => {
      closed = { code: ev.code, reason: ev.reason, at: Date.now() };
      while (closeWaiters.length > 0) closeWaiters.shift()(closed);
      while (waiters.length > 0) waiters.shift()(Symbol.for("closed"));
    });

    const onOpen = () => {
      ws.removeEventListener("error", onErr);
      resolve({
        ws,
        nextMessage(timeoutMs = 10_000) {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          if (closed) return Promise.reject(new Error(`ws already closed: ${closed.code} ${closed.reason}`));
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              const i = waiters.indexOf(onMsg);
              if (i >= 0) waiters.splice(i, 1);
              rej(new Error("timed out waiting for ws message"));
            }, timeoutMs);
            const onMsg = (msg) => {
              clearTimeout(t);
              if (msg === Symbol.for("closed")) {
                rej(new Error(`ws closed while waiting: ${closed?.code} ${closed?.reason}`));
              } else {
                res(msg);
              }
            };
            waiters.push(onMsg);
          });
        },
        waitClose(timeoutMs = 5000, label = "ws") {
          if (closed) return Promise.resolve(closed);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error(`timed out waiting for ws close (${label})`)), timeoutMs);
            closeWaiters.push((info) => {
              clearTimeout(t);
              res(info);
            });
          });
        },
        close(code = 1000, reason = "bye") {
          try {
            ws.close(code, reason);
          } catch {
            // Already closed.
          }
        },
      });
    };
    const onErr = () => reject(new Error(`failed to connect ws ${url}`));
    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("error", onErr, { once: true });
  });
}

export async function generateCode(baseUrl, secret) {
  const res = await fetch(`${baseUrl}/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "action=code",
  });
  assert.equal(res.status, 200);
  const html = await res.text();
  const m = /data-code="([A-Z2-9]{8})"/.exec(html);
  assert.ok(m, "expected pairing code in HTML");
  return { code: m[1], html };
}

export async function pairPrincipal(baseUrl, secret, kind, name) {
  const { code } = await generateCode(baseUrl, secret);
  const res = await fetch(`${baseUrl}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: formatCode(code).toLowerCase(), kind, name }),
  });
  assert.equal(res.status, 200);
  return { code, ...(await res.json()) };
}

export function findSqliteFiles(root) {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".sqlite")) out.push(full);
    }
  };
  walk(root);
  return out;
}
