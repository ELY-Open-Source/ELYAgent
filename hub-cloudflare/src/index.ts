import { DurableObject } from "cloudflare:workers";
import {
  adminCookieHeader,
  clearAdminCookieHeader,
  extractBearer,
  isBearerSecret,
  normalizeCode,
  randomCode,
  randomId,
  randomToken,
  sha256Hex,
  signAdminCookie,
  timingSafeEqual,
  validMachineId,
  verifyAdminCookie,
} from "./crypto";
import {
  pageHeaders,
  pickLang,
  renderErrorPage,
  renderLoginPage,
  renderPairingPage,
  type CopyKey,
  type PairedEntry,
} from "./page";
import {
  decodeUplinkMessage,
  encodeBinary,
  encodeClose,
  encodeOpen,
  encodeText,
  exceedsByteLimit,
  MAX_WS_BYTES,
} from "./wire";

export interface Env {
  HUB: DurableObjectNamespace<Hub>;
  HUB_SECRET?: string;
}

type PrincipalKind = "machine" | "device";

interface PrincipalRow {
  [key: string]: SqlStorageValue;
  id: string;
  kind: string;
  name: string;
}

interface WsMeta {
  role: "uplink" | "client";
  connId: string;
  machineId: string;
  principalId: string;
  /** Strictly monotonic uplink sequence on uplink sockets; matched against client sockets' `uplinkId`. */
  seq?: number;
  uplinkId?: string;
}

export interface MachineDto {
  id: string;
  name: string;
  online: boolean;
}

const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_PRUNE_MS = 60 * 60 * 1000;
const PAIR_WINDOW_MS = 60 * 1000;
const PAIR_MAX_FAILURES = 10;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_NAME_LEN = 64;
const LOCAL_MACHINE_ID = "local";

const CLOSE_REVOKED = 4001;
const CLOSE_OFFLINE = 4002;
const CLOSE_REPLACED = 4003;
const CLOSE_INVALID = 4004;
const CLOSE_TOO_BIG = 4009;

function safeClose(ws: WebSocket, code: number, reason: string): void {
  const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
  try {
    ws.close(safeCode, reason.slice(0, 120));
  } catch (e) {
    console.warn("hub: ws close failed", { code: safeCode, error: String(e) });
  }
}

function jsonNoStore(data: unknown, status = 200, extra?: Record<string, string>): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LEN) return null;
  return trimmed;
}

function isSameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin && origin !== "null") return origin === url.origin;
  return request.headers.get("sec-fetch-site") === "same-origin";
}

async function readBoundedText(request: Request, limit: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const len = Number(declared);
    if (!Number.isFinite(len) || len < 0 || len > limit) return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

export class Hub extends DurableObject<Env> {
  private readonly activePrincipals = new Set<string>();
  private readonly closeNotified = new Set<string>();
  private readonly metaCache = new WeakMap<WebSocket, WsMeta>();
  private httpReqCount = 0;
  private wsMsgCount = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS principals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('machine', 'device')),
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        revoked_at INTEGER,
        uplink_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pair_failures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL
      );
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    for (const row of ctx.storage.sql.exec<{ id: string }>("SELECT id FROM principals WHERE revoked_at IS NULL")) {
      this.activePrincipals.add(row.id);
    }
  }

  private lookupByTokenHash(tokenHash: string): { id: string; kind: PrincipalKind; name: string } | null {
    const rows = this.ctx.storage.sql
      .exec<PrincipalRow>(
        "SELECT id, kind, name FROM principals WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1",
        tokenHash,
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0];
    if (row.kind !== "machine" && row.kind !== "device") return null;
    return { id: row.id, kind: row.kind, name: row.name };
  }

  private readMeta(ws: WebSocket): WsMeta | null {
    const cached = this.metaCache.get(ws);
    if (cached) return cached;
    const raw = ws.deserializeAttachment() as WsMeta | null;
    if (raw) this.metaCache.set(ws, raw);
    return raw;
  }

  private activeUplink(machineId: string): { ws: WebSocket; meta: WsMeta } | null {
    let best: { ws: WebSocket; meta: WsMeta } | null = null;
    for (const ws of this.ctx.getWebSockets(`u:${machineId}`)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const meta = this.readMeta(ws);
      if (!meta || meta.role !== "uplink") continue;
      if (!best || (meta.seq ?? 0) > (best.meta.seq ?? 0)) {
        best = { ws, meta };
      }
    }
    return best;
  }

  private findUplinkByConnId(machineId: string, connId: string): WebSocket | null {
    for (const ws of this.ctx.getWebSockets(`u:${machineId}`)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const meta = this.readMeta(ws);
      if (meta?.role === "uplink" && meta.connId === connId) return ws;
    }
    return null;
  }

  private listEntries(): { machines: PairedEntry[]; devices: PairedEntry[] } {
    const rows = this.ctx.storage.sql
      .exec<PrincipalRow>("SELECT id, kind, name FROM principals WHERE revoked_at IS NULL ORDER BY created_at ASC")
      .toArray();
    const machines: PairedEntry[] = [];
    const devices: PairedEntry[] = [];
    for (const row of rows) {
      if (row.kind === "machine") {
        machines.push({
          id: row.id,
          kind: "machine",
          name: row.name,
          online: this.activeUplink(row.id) !== null,
        });
      } else if (row.kind === "device") {
        devices.push({ id: row.id, kind: "device", name: row.name, online: false });
      }
    }
    return { machines, devices };
  }

  async adminState(): Promise<{ machines: PairedEntry[]; devices: PairedEntry[] }> {
    this.httpReqCount++;
    return this.listEntries();
  }

  async createCode(): Promise<{ code: string; minutes: number; machines: PairedEntry[]; devices: PairedEntry[] }> {
    this.httpReqCount++;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "DELETE FROM pairing_codes WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)",
      now - CODE_PRUNE_MS,
      now - CODE_PRUNE_MS,
    );
    const code = randomCode();
    const codeHash = await sha256Hex(code);
    this.ctx.storage.sql.exec(
      "INSERT INTO pairing_codes (code_hash, created_at, expires_at, used_at) VALUES (?, ?, ?, NULL)",
      codeHash,
      now,
      now + CODE_TTL_MS,
    );
    console.log("hub: pairing code created", { expiresAt: now + CODE_TTL_MS });
    return { code, minutes: CODE_TTL_MS / 60_000, ...this.listEntries() };
  }

  async revoke(id: string): Promise<{ found: boolean; machines: PairedEntry[]; devices: PairedEntry[] }> {
    this.httpReqCount++;
    const now = Date.now();
    const updated = this.ctx.storage.sql.exec(
      "UPDATE principals SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
      now,
      id,
    );
    if (updated.rowsWritten === 0) {
      return { found: false, ...this.listEntries() };
    }
    this.activePrincipals.delete(id);

    const ownSockets = this.ctx.getWebSockets(`p:${id}`);
    for (const ws of ownSockets) {
      const meta = this.readMeta(ws);
      if (meta?.role === "client" && meta.uplinkId) {
        const uplink = this.findUplinkByConnId(meta.machineId, meta.uplinkId);
        if (uplink) {
          this.closeNotified.add(meta.connId);
          try {
            uplink.send(encodeClose(meta.connId));
          } catch (e) {
            console.warn("hub: failed sending close on revoke", { connId: meta.connId, error: String(e) });
          }
        }
      }
      safeClose(ws, CLOSE_REVOKED, "revoked");
    }

    const inboundClients = this.ctx.getWebSockets(`m:${id}`);
    for (const ws of inboundClients) {
      safeClose(ws, CLOSE_REVOKED, "machine revoked");
    }

    console.log("hub: principal revoked", { id, closedOwn: ownSockets.length, closedInbound: inboundClients.length });
    return { found: true, ...this.listEntries() };
  }

  async pair(
    code: string,
    kind: PrincipalKind,
    name: string,
  ): Promise<
    | { ok: true; id: string; kind: PrincipalKind; name: string; token: string }
    | { ok: false; status: 401 | 429; error: string }
  > {
    this.httpReqCount++;
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM pair_failures WHERE at < ?", now - PAIR_WINDOW_MS);
    const failures = this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM pair_failures").one().n;
    if (failures >= PAIR_MAX_FAILURES) {
      console.warn("hub: pairing rate limited", { failures });
      return { ok: false, status: 429, error: "rate_limited" };
    }

    const codeHash = await sha256Hex(code);
    const consumed = this.ctx.storage.sql.exec(
      "UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?",
      now,
      codeHash,
      now,
    );
    if (consumed.rowsWritten !== 1) {
      this.ctx.storage.sql.exec("INSERT INTO pair_failures (at) VALUES (?)", now);
      console.warn("hub: invalid or expired pairing code");
      return { ok: false, status: 401, error: "invalid_code" };
    }

    const id = randomId(kind === "machine" ? "m" : "d");
    const token = randomToken();
    const tokenHash = await sha256Hex(token);
    this.ctx.storage.sql.exec(
      "INSERT INTO principals (id, kind, name, token_hash, created_at, last_seen_at, revoked_at, uplink_seq) VALUES (?, ?, ?, ?, ?, ?, NULL, 0)",
      id,
      kind,
      name,
      tokenHash,
      now,
      now,
    );
    this.activePrincipals.add(id);
    console.log("hub: paired", { id, kind, name });
    return { ok: true, id, kind, name, token };
  }

  async machines(tokenHash: string): Promise<MachineDto[] | null> {
    this.httpReqCount++;
    const principal = this.lookupByTokenHash(tokenHash);
    if (!principal) return null;
    const { machines } = this.listEntries();
    return machines.map(({ id, name, online }) => ({ id, name, online }));
  }

  override async fetch(request: Request): Promise<Response> {
    this.httpReqCount++;
    const url = new URL(request.url);
    const upgrade = request.headers.get("upgrade");
    if (!upgrade || upgrade.toLowerCase() !== "websocket") {
      return new Response("upgrade required", { status: 426 });
    }
    const token = extractBearer(request.headers.get("authorization"));
    if (!token) {
      return new Response("unauthorized", { status: 401 });
    }
    const tokenHash = await sha256Hex(token);
    const principal = this.lookupByTokenHash(tokenHash);
    if (!principal) {
      return new Response("unauthorized", { status: 401 });
    }

    if (url.pathname === "/api/uplink") {
      return this.handleUplinkUpgrade(request, principal);
    }
    if (url.pathname.startsWith("/api/m/")) {
      const machineId = url.pathname.slice("/api/m/".length);
      return this.handleTunnelUpgrade(machineId, principal);
    }
    return new Response("not found", { status: 404 });
  }

  private handleUplinkUpgrade(request: Request, principal: { id: string; kind: PrincipalKind; name: string }): Response {
    if (principal.kind !== "machine") {
      return new Response("forbidden", { status: 403 });
    }
    const machineId = principal.id;
    const renamed = cleanName(request.headers.get("x-ely-machine-name"));
    const now = Date.now();
    const seqRow = renamed && renamed !== principal.name
      ? this.ctx.storage.sql
          .exec<{ uplink_seq: number }>(
            "UPDATE principals SET name = ?, last_seen_at = ?, uplink_seq = uplink_seq + 1 WHERE id = ? RETURNING uplink_seq",
            renamed,
            now,
            machineId,
          )
          .one()
      : this.ctx.storage.sql
          .exec<{ uplink_seq: number }>(
            "UPDATE principals SET last_seen_at = ?, uplink_seq = uplink_seq + 1 WHERE id = ? RETURNING uplink_seq",
            now,
            machineId,
          )
          .one();

    const connId = randomId("c");
    for (const stale of this.ctx.getWebSockets(`u:${machineId}`)) {
      safeClose(stale, 1000, "replaced");
    }
    for (const orphan of this.ctx.getWebSockets(`m:${machineId}`)) {
      safeClose(orphan, CLOSE_REPLACED, "uplink replaced");
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const meta: WsMeta = { role: "uplink", connId, machineId, principalId: machineId, seq: seqRow.uplink_seq };
    this.ctx.acceptWebSocket(server, ["uplink", `u:${machineId}`, `p:${machineId}`]);
    server.serializeAttachment(meta);
    this.metaCache.set(server, meta);
    console.log("hub: uplink connected", { machineId, connId, seq: seqRow.uplink_seq, httpReqCount: this.httpReqCount });
    return new Response(null, { status: 101, webSocket: client });
  }

  private handleTunnelUpgrade(machineId: string, principal: { id: string; kind: PrincipalKind }): Response {
    if (!validMachineId(machineId)) {
      return new Response("invalid machine id", { status: 400 });
    }
    if (machineId === LOCAL_MACHINE_ID) {
      return new Response("machine not found", { status: 404 });
    }
    const exists = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM principals WHERE id = ? AND kind = 'machine' AND revoked_at IS NULL LIMIT 1",
        machineId,
      )
      .toArray();
    if (exists.length === 0) {
      return new Response("machine not found", { status: 404 });
    }
    const uplink = this.activeUplink(machineId);
    if (!uplink) {
      return new Response("machine offline", { status: 503 });
    }

    const connId = randomId("c");
    try {
      uplink.ws.send(encodeOpen(connId));
    } catch (e) {
      console.warn("hub: uplink send open failed", { machineId, error: String(e) });
      safeClose(uplink.ws, CLOSE_OFFLINE, "uplink dead");
      return new Response("machine offline", { status: 503 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const meta: WsMeta = {
      role: "client",
      connId,
      machineId,
      principalId: principal.id,
      uplinkId: uplink.meta.connId,
    };
    this.ctx.acceptWebSocket(server, ["client", `c:${connId}`, `m:${machineId}`, `p:${principal.id}`]);
    server.serializeAttachment(meta);
    this.metaCache.set(server, meta);
    this.ctx.storage.sql.exec("UPDATE principals SET last_seen_at = ? WHERE id = ?", Date.now(), principal.id);
    console.log("hub: tunnel connected", { connId, machineId, principalId: principal.id, httpReqCount: this.httpReqCount });
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.wsMsgCount++;
    const meta = this.readMeta(ws);
    if (!meta) {
      safeClose(ws, CLOSE_INVALID, "missing metadata");
      return;
    }
    if (!this.activePrincipals.has(meta.principalId) || !this.activePrincipals.has(meta.machineId)) {
      safeClose(ws, CLOSE_REVOKED, "revoked");
      return;
    }
    if (meta.role === "client") {
      if (exceedsByteLimit(message, MAX_WS_BYTES)) {
        console.warn("hub: client ws message exceeded limit", { connId: meta.connId });
        safeClose(ws, CLOSE_TOO_BIG, "message too big");
        return;
      }
      const uplink = meta.uplinkId ? this.findUplinkByConnId(meta.machineId, meta.uplinkId) : null;
      if (!uplink) {
        safeClose(ws, CLOSE_OFFLINE, "machine offline");
        return;
      }
      try {
        if (typeof message === "string") {
          uplink.send(encodeText(meta.connId, message));
        } else {
          uplink.send(encodeBinary(meta.connId, message));
        }
      } catch (e) {
        console.warn("hub: forward client->uplink failed", { connId: meta.connId, error: String(e) });
        safeClose(ws, CLOSE_OFFLINE, "uplink error");
      }
      return;
    }

    const frame = decodeUplinkMessage(message);
    if (!frame || frame.kind === "open") {
      console.warn("hub: invalid uplink frame", { machineId: meta.machineId });
      safeClose(ws, CLOSE_INVALID, "invalid uplink frame");
      return;
    }
    const target = this.findClientForUplink(frame.connId, meta.machineId, meta.connId);
    if (!target) return;
    if (frame.kind === "close") {
      this.closeNotified.add(frame.connId);
      safeClose(target, 1000, "closed by machine");
      return;
    }
    if (exceedsByteLimit(frame.data, MAX_WS_BYTES)) {
      console.warn("hub: uplink payload exceeded limit", { machineId: meta.machineId, connId: frame.connId });
      this.closeNotified.add(frame.connId);
      try {
        ws.send(encodeClose(frame.connId));
      } catch (e) {
        console.warn("hub: notify uplink oversize close failed", { connId: frame.connId, error: String(e) });
      }
      safeClose(target, CLOSE_TOO_BIG, "message too big");
      return;
    }
    try {
      target.send(frame.data);
    } catch (e) {
      console.warn("hub: forward uplink->client failed", { connId: frame.connId, error: String(e) });
      safeClose(target, CLOSE_OFFLINE, "client send failed");
    }
  }

  private findClientForUplink(connId: string, machineId: string, uplinkId: string): WebSocket | null {
    for (const sock of this.ctx.getWebSockets(`c:${connId}`)) {
      if (sock.readyState !== WebSocket.OPEN) continue;
      const meta = this.readMeta(sock);
      if (meta?.role === "client" && meta.machineId === machineId && meta.uplinkId === uplinkId) return sock;
    }
    return null;
  }

  private cleanupSocket(ws: WebSocket): void {
    const meta = this.readMeta(ws);
    if (!meta) return;
    if (meta.role === "client") {
      if (!this.closeNotified.delete(meta.connId)) {
        const uplink = meta.uplinkId ? this.findUplinkByConnId(meta.machineId, meta.uplinkId) : null;
        if (uplink) {
          try {
            uplink.send(encodeClose(meta.connId));
          } catch (e) {
            console.warn("hub: notify uplink close failed", { connId: meta.connId, error: String(e) });
          }
        }
      }
      console.log(
        `hub: socket closed role=client conn=${meta.connId} machine=${meta.machineId} http_requests=${this.httpReqCount} ws_messages=${this.wsMsgCount}`,
      );
      return;
    }

    for (const client of this.ctx.getWebSockets(`m:${meta.machineId}`)) {
      const cMeta = this.readMeta(client);
      if (cMeta?.uplinkId === meta.connId) {
        safeClose(client, CLOSE_OFFLINE, "machine offline");
      }
    }
    console.log(
      `hub: socket closed role=uplink conn=${meta.connId} machine=${meta.machineId} http_requests=${this.httpReqCount} ws_messages=${this.wsMsgCount}`,
    );
  }

  override webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.cleanupSocket(ws);
    if (ws.readyState !== WebSocket.CLOSED) {
      safeClose(ws, code, reason);
    }
  }

  override webSocketError(ws: WebSocket, error: unknown): void {
    console.error("hub: websocket error", { error: String(error) });
    this.cleanupSocket(ws);
    safeClose(ws, CLOSE_OFFLINE, "error");
  }
}

async function parsePostForm(request: Request): Promise<URLSearchParams | null> {
  const ctype = (request.headers.get("content-type") ?? "").toLowerCase();
  if (ctype.includes("multipart/form-data")) {
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      const len = Number(declared);
      if (!Number.isFinite(len) || len < 0 || len > MAX_BODY_BYTES) return null;
    }
    try {
      const fd = await request.formData();
      const params = new URLSearchParams();
      fd.forEach((v, k) => {
        if (typeof v === "string") params.append(k, v);
      });
      return params;
    } catch {
      return null;
    }
  }
  const raw = await readBoundedText(request, MAX_BODY_BYTES);
  if (raw === null) return null;
  return new URLSearchParams(raw);
}

async function handlePairingPage(request: Request, env: Env, url: URL): Promise<Response> {
  const lang = pickLang(url, request.headers.get("accept-language"));
  const secret = env.HUB_SECRET;
  if (!secret) {
    console.error("hub: HUB_SECRET is not set");
    return new Response(renderErrorPage(lang, "error.misconfigured"), { status: 500, headers: pageHeaders() });
  }

  const secure = url.protocol === "https:";
  const bearerAuthed = await isBearerSecret(request.headers.get("authorization"), secret);
  const cookieAuthed = !bearerAuthed && (await verifyAdminCookie(secret, request.headers.get("cookie")));
  const authed = bearerAuthed || cookieAuthed;

  if (request.method === "GET") {
    if (!authed) {
      return new Response(renderLoginPage(lang), { status: 200, headers: pageHeaders() });
    }
    const state = await env.HUB.getByName("hub").adminState();
    return new Response(renderPairingPage(lang, state), { status: 200, headers: pageHeaders() });
  }

  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  if (!bearerAuthed && !isSameOrigin(request, url)) {
    return new Response(renderErrorPage(lang, "error.csrf"), { status: 403, headers: pageHeaders() });
  }

  const form = await parsePostForm(request);
  if (!form) {
    return new Response("bad request", { status: 400 });
  }
  const action = form.get("action") ?? "";

  if (action === "login") {
    const submitted = form.get("secret") ?? "";
    if (!(await timingSafeEqual(submitted, secret))) {
      return new Response(renderLoginPage(lang, "auth.invalid"), { status: 401, headers: pageHeaders() });
    }
    const cookieVal = await signAdminCookie(secret);
    const headers = pageHeaders({ Location: `/?lang=${lang}`, "Set-Cookie": adminCookieHeader(cookieVal, secure) });
    return new Response(null, { status: 303, headers });
  }

  if (!authed) {
    return new Response(renderLoginPage(lang, "auth.invalid"), { status: 401, headers: pageHeaders() });
  }

  if (action === "logout") {
    const headers = pageHeaders({ Location: `/?lang=${lang}`, "Set-Cookie": clearAdminCookieHeader(secure) });
    return new Response(null, { status: 303, headers });
  }

  const hub = env.HUB.getByName("hub");
  if (action === "code") {
    const res = await hub.createCode();
    if (bearerAuthed && (request.headers.get("accept") ?? "").includes("application/json")) {
      return Response.json({ code: res.code, minutes: res.minutes }, { headers: { "Cache-Control": "no-store" } });
    }
    return new Response(
      renderPairingPage(lang, {
        code: { value: res.code, minutes: res.minutes },
        machines: res.machines,
        devices: res.devices,
      }),
      { status: 200, headers: pageHeaders() },
    );
  }

  if (action === "revoke") {
    const id = (form.get("id") ?? "").trim();
    const res = await hub.revoke(id);
    const notice: CopyKey | undefined = res.found ? undefined : "error.revoked_missing";
    return new Response(renderPairingPage(lang, { notice, machines: res.machines, devices: res.devices }), {
      status: res.found ? 200 : 404,
      headers: pageHeaders(),
    });
  }

  return new Response("bad request", { status: 400 });
}

async function handlePairApi(request: Request, env: Env): Promise<Response> {
  if (!env.HUB_SECRET) {
    console.error("hub: HUB_SECRET is not set");
    return jsonNoStore({ error: "misconfigured" }, 500);
  }
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const raw = await readBoundedText(request, MAX_BODY_BYTES);
  if (raw === null) {
    return jsonNoStore({ error: "payload_too_large" }, 413);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return jsonNoStore({ error: "invalid_json" }, 400);
  }
  if (typeof body !== "object" || body === null) {
    return jsonNoStore({ error: "invalid_body" }, 400);
  }
  const obj = body as Record<string, unknown>;
  const code = typeof obj.code === "string" ? normalizeCode(obj.code) : null;
  const kind = obj.kind === "machine" || obj.kind === "device" ? obj.kind : null;
  const name = cleanName(obj.name);
  if (!code || !kind || !name) {
    return jsonNoStore({ error: "invalid_params" }, 400);
  }
  const res = await env.HUB.getByName("hub").pair(code, kind, name);
  if (!res.ok) {
    const extra = res.status === 429 ? { "Retry-After": "60" } : undefined;
    return jsonNoStore({ error: res.error }, res.status, extra);
  }
  return jsonNoStore({ id: res.id, kind: res.kind, name: res.name, token: res.token }, 200);
}

async function handleMachinesApi(request: Request, env: Env): Promise<Response> {
  if (!env.HUB_SECRET) {
    console.error("hub: HUB_SECRET is not set");
    return jsonNoStore({ error: "misconfigured" }, 500);
  }
  if (request.method !== "GET") {
    return new Response("method not allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const token = extractBearer(request.headers.get("authorization"));
  if (!token) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }
  const tokenHash = await sha256Hex(token);
  const list = await env.HUB.getByName("hub").machines(tokenHash);
  if (!list) {
    return jsonNoStore({ error: "unauthorized" }, 401);
  }
  return jsonNoStore(list, 200);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return handlePairingPage(request, env, url);
    }
    if (url.pathname === "/api/pair") {
      return handlePairApi(request, env);
    }
    if (url.pathname === "/api/machines") {
      return handleMachinesApi(request, env);
    }
    if (url.pathname === "/api/uplink" || url.pathname.startsWith("/api/m/")) {
      if (!env.HUB_SECRET) {
        console.error("hub: HUB_SECRET is not set");
        return new Response("HUB_SECRET is not set", { status: 500 });
      }
      if (request.method !== "GET") {
        return new Response("method not allowed", { status: 405, headers: { Allow: "GET" } });
      }
      const upgrade = request.headers.get("upgrade");
      if (!upgrade || upgrade.toLowerCase() !== "websocket") {
        return new Response("upgrade required", { status: 426 });
      }
      if (!extractBearer(request.headers.get("authorization"))) {
        return new Response("unauthorized", { status: 401 });
      }
      if (url.pathname.startsWith("/api/m/")) {
        const machineId = url.pathname.slice("/api/m/".length);
        if (!validMachineId(machineId)) {
          return new Response("invalid machine id", { status: 400 });
        }
      }
      return env.HUB.getByName("hub").fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
