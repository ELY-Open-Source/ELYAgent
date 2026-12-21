import { expect, test } from "nsh/test";
import { Failed } from "../net/core";
import { classifyLinkError, normalizeHubUrl, normalizePairingCode } from "./connection";

test("normalizeHubUrl validates http/https bases and strips trailing slashes", () => {
  expect(normalizeHubUrl("https://hub.example.com///")).toBe("https://hub.example.com");
  expect(normalizeHubUrl(" http://127.0.0.1:8787/ ")).toBe("http://127.0.0.1:8787");
  expect(normalizeHubUrl("https://[::1]:8443/ely")).toBe("https://[::1]:8443/ely");
  expect(normalizeHubUrl("http://localhost:8787")).toBe("http://localhost:8787");
  expect(normalizeHubUrl("http://127.255.0.1:8787")).toBe("http://127.255.0.1:8787");
  expect(normalizeHubUrl("http://[::1]:8787")).toBe("http://[::1]:8787");
  for (const bad of [
    "",
    "hub.example.com",
    "http://hub.example.com",
    "http://10.0.0.2:8787",
    "http://127.999.999.999",
    "http://127.0.0.256:8787",
    "ws://hub.example.com",
    "ftp://hub.example.com",
    "https://user:pass@hub.example.com",
    "https://hub.example.com?a=1",
    "https://hub.example.com#frag",
    "https://hub.example.com:99999",
    "http:///only-path",
  ]) {
    expect(normalizeHubUrl(bad)).toBeNull();
  }
});

test("normalizePairingCode accepts spaced/dashed 8-char unambiguous codes", () => {
  expect(normalizePairingCode(" abcd-2345 ")).toBe("ABCD2345");
  expect(normalizePairingCode("wxyz 6789")).toBe("WXYZ6789");
  for (const bad of ["", "ABCD234", "ABCD23456", "00001111", "OOOOLLLL"]) {
    expect(normalizePairingCode(bad)).toBeNull();
  }
});

test("classifyLinkError maps Core link error kinds to localized keys", () => {
  expect(classifyLinkError(new Failed({ kind: "invalid_code", message: "bad" }))).toEqual({
    key: "connection.error.invalid_code",
    raw: null,
  });
  expect(classifyLinkError(new Failed({ kind: "rate_limited", message: "slow" }))).toEqual({
    key: "connection.error.rate_limited",
    raw: null,
  });
  expect(classifyLinkError(new Failed({ kind: "upstream", message: "502" }))).toEqual({
    key: "connection.error.upstream",
    raw: null,
  });
  expect(classifyLinkError(new Failed({ kind: "upstream", message: "Tailscale helper failed: exit 1" }), "tailscale")).toEqual({
    key: "connection.error.failed",
    raw: "Tailscale helper failed: exit 1",
  });
  expect(classifyLinkError(new Failed({ kind: "unavailable", message: "Another link setup is already in progress; wait for it to finish" }))).toEqual({
    key: "connection.error.busy",
    raw: null,
  });
  expect(classifyLinkError(new Failed({ kind: "unavailable", message: "Cannot find the ely-tailnet helper binary" }))).toEqual({
    key: "connection.error.tailnet_missing",
    raw: null,
  });
  expect(classifyLinkError(new Error("boom"))).toEqual({
    key: "connection.error.failed",
    raw: null,
  });
});
