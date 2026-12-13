const ENCODER = new TextEncoder();
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const CONN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BIN_TAG = 0x42; // 'B'

/** Maximum WebSocket payload relayed through the hub (matches core/src/remote.rs and NSH's 8 MiB cap). */
export const MAX_WS_BYTES = 8 << 20;

export type UplinkFrame =
  | { kind: "open"; connId: string }
  | { kind: "close"; connId: string }
  | { kind: "text"; connId: string; data: string }
  | { kind: "binary"; connId: string; data: Uint8Array };

export function validConnId(id: string): boolean {
  return CONN_ID_RE.test(id);
}

export function encodeOpen(connId: string): string {
  return `O ${connId}`;
}

export function encodeClose(connId: string): string {
  return `C ${connId}`;
}

/** Wraps an opaque text frame with its tunnel connection id without parsing or escaping the payload. */
export function encodeText(connId: string, data: string): string {
  return `M ${connId}\n${data}`;
}

/** Wraps an opaque binary frame as `[0x42, lenHi, lenLo, ...utf8(connId), ...payload]`. */
export function encodeBinary(connId: string, data: ArrayBuffer | Uint8Array): Uint8Array {
  const idBytes = ENCODER.encode(connId);
  const payload = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(3 + idBytes.length + payload.length);
  out[0] = BIN_TAG;
  out[1] = (idBytes.length >> 8) & 0xff;
  out[2] = idBytes.length & 0xff;
  out.set(idBytes, 3);
  out.set(payload, 3 + idBytes.length);
  return out;
}

export function decodeUplinkMessage(message: string | ArrayBuffer): UplinkFrame | null {
  if (typeof message === "string") {
    if (message.startsWith("M ")) {
      const nl = message.slice(0, 68).indexOf("\n", 2);
      if (nl < 3) return null;
      const connId = message.slice(2, nl);
      if (!validConnId(connId)) return null;
      return { kind: "text", connId, data: message.slice(nl + 1) };
    }
    if (message.startsWith("C ")) {
      if (message.length > 66) return null;
      const connId = message.slice(2);
      return validConnId(connId) ? { kind: "close", connId } : null;
    }
    if (message.startsWith("O ")) {
      if (message.length > 66) return null;
      const connId = message.slice(2);
      return validConnId(connId) ? { kind: "open", connId } : null;
    }
    return null;
  }

  const bytes = new Uint8Array(message);
  if (bytes.length < 4 || bytes[0] !== BIN_TAG) return null;
  const idLen = (bytes[1] << 8) | bytes[2];
  if (idLen < 1 || 3 + idLen > bytes.length) return null;
  let connId: string;
  try {
    connId = DECODER.decode(bytes.subarray(3, 3 + idLen));
  } catch {
    return null;
  }
  if (!validConnId(connId)) return null;
  return { kind: "binary", connId, data: bytes.subarray(3 + idLen) };
}

/** Computes exact UTF-8 byte length matching TextEncoder without allocating a copy. */
export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function exceedsByteLimit(message: string | ArrayBuffer | Uint8Array, limit: number): boolean {
  if (typeof message !== "string") return message.byteLength > limit;
  if (message.length > limit) return true;
  if (message.length * 3 <= limit) return false;
  return utf8ByteLength(message) > limit;
}
