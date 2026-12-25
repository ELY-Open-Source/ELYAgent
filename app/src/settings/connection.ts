import { Failed } from "../net/core";

const CODE_RE = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;
const URL_RE = /^(https?):\/\/([^/\s@?#]+)(\/[^\s?#]*)?$/;
const LOOPBACK_RE = /^(localhost|127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}|\[::1\])(:\d+)?$/i;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::(\d+))?$/;
const HOST_PORT_RE = /^[^:\s]+(?::(\d+))?$/;

type LinkErrorKey =
  | "connection.error.url"
  | "connection.error.code"
  | "connection.error.invalid_code"
  | "connection.error.rate_limited"
  | "connection.error.upstream"
  | "connection.error.busy"
  | "connection.error.tailnet_missing"
  | "connection.error.open_url"
  | "connection.error.failed";

export type LinkErrorDisplay = {
  key: LinkErrorKey;
  raw: string | null;
};

/** Validates an https hub base URL (http only for loopback; no credentials, query, or fragment) and strips trailing slashes; the scheme may be typed in any case. */
export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/^https?(?=:)/i, (scheme) => scheme.toLowerCase());
  const match = URL_RE.exec(trimmed);
  if (!match) return null;
  const authority = match[2];
  if (match[1] === "http" && !LOOPBACK_RE.test(authority)) return null;
  const portMatch = authority.startsWith("[") ? IPV6_HOST_RE.exec(authority) : HOST_PORT_RE.exec(authority);
  if (!portMatch) return null;
  if (portMatch[1] !== undefined) {
    const port = Number(portMatch[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  return trimmed.replace(/\/+$/, "");
}

/** Normalizes an 8-character pairing code as Core and the hub do: drops Unicode White_Space and dashes, uppercases ASCII only. */
export function normalizePairingCode(raw: string): string | null {
  const cleaned = raw.replace(/[\p{White_Space}-]+/gu, "").replace(/[a-z]/g, (c) => c.toUpperCase());
  return CODE_RE.test(cleaned) ? cleaned : null;
}

/** Maps Core link.get/link.set errors to localized copy keys. */
export function classifyLinkError(err: unknown, method: "cloudflare" | "tailscale" = "cloudflare"): LinkErrorDisplay {
  if (err instanceof Failed) {
    switch (err.failure.kind) {
      case "invalid_code":
        return { key: "connection.error.invalid_code", raw: null };
      case "rate_limited":
        return { key: "connection.error.rate_limited", raw: null };
      case "upstream":
        if (method === "tailscale") {
          return { key: "connection.error.failed", raw: err.failure.message || null };
        }
        return { key: "connection.error.upstream", raw: null };
      case "unavailable":
        if (/in progress/i.test(err.failure.message)) return { key: "connection.error.busy", raw: null };
        if (/ely-tailnet|helper/i.test(err.failure.message)) return { key: "connection.error.tailnet_missing", raw: null };
        return { key: "connection.error.failed", raw: err.failure.message || null };
      case "bad_request":
        return { key: "connection.error.failed", raw: err.failure.message || null };
      default:
        return { key: "connection.error.failed", raw: err.failure.message || null };
    }
  }
  return { key: "connection.error.failed", raw: null };
}
