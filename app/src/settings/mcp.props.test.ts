import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { McpEntry } from "../protocol/McpEntry";
import type { McpServer } from "../protocol/McpServer";
import { applyDraft, isServerName, MASK, serverJson, withEnabled, without } from "./mcp";

const text = (rng: Rng) => rng.pick(["x", "npx", "${HOME}", MASK, "a b", "\"q\"", "ü", ""]);
const map = (rng: Rng) => Object.fromEntries(Array.from({ length: rng.int(0, 2) }, (_, i) => [`K${i}`, text(rng)]));
const server = (rng: Rng): McpServer => {
  const off = { ...(rng.bool() ? { disabled: true } : {}), ...(rng.bool() ? { timeout: 30, tags: ["a"] } : {}) };
  if (rng.bool()) return { command: text(rng), args: Array.from({ length: rng.int(0, 2) }, () => text(rng)), env: map(rng), ...off };
  return { type: rng.pick(["http", "sse"] as const), url: text(rng), headers: map(rng), ...off };
};
const entries = (rng: Rng): McpEntry[] => Array.from({ length: rng.int(1, 4) }, (_, i) => ({ name: i === 0 && rng.bool() ? "ely" : `s${i}`, server: server(rng) }));

test("an unchanged edit gives back the same file, switches, unknown fields and a server named ely included (T131, T152)", async () => {
  await forAll(300, (rng, log) => {
    const saved = entries(rng);
    const pick = rng.pick(saved);
    log.push(JSON.stringify(saved), pick.name);
    const made = applyDraft(saved, { previous: pick.name, name: pick.name, json: serverJson(pick.server) });
    if (!made.ok) throw new Error(JSON.stringify(made.error));
    expect(made.servers.mcpServers).toEqual(Object.fromEntries(saved.map((e) => [e.name, e.server])));
    expect(made.names).toEqual([pick.name]);
  });
});

test("the switch and delete touch only the one server (T131)", async () => {
  await forAll(300, (rng, log) => {
    const saved = entries(rng);
    const pick = rng.pick(saved);
    const on = rng.bool();
    log.push(JSON.stringify(saved), pick.name, String(on));
    const flipped = withEnabled(saved, pick.name, on).mcpServers;
    const gone = without(saved, pick.name).mcpServers;
    for (const e of saved) {
      if (e.name === pick.name) {
        expect(flipped[e.name].disabled === true).toBe(!on);
        const { disabled: _, ...rest } = flipped[e.name];
        const { disabled: __, ...was } = e.server;
        expect(rest).toEqual(was);
        expect(gone[e.name]).toBeUndefined();
      } else {
        expect(flipped[e.name]).toEqual(e.server);
        expect(gone[e.name]).toEqual(e.server);
      }
    }
  });
});

test("a name passes exactly when Core's check passes: Rust trim is Unicode White_Space, control is Cc (T131)", async () => {
  const SPACES = ["\t", " ", "\u0085", "\u00a0", "\u2028", "\u3000", "\ufeff", "\u200b", "\u0007", "\u007f"];
  const core = (n: string) => n.length > 0 && !/^\p{White_Space}|\p{White_Space}$/u.test(n) && !/\p{Cc}/u.test(n);
  await forAll(400, (rng, log) => {
    const base = rng.pick(["", "a", "gh", "a-b"]);
    const at = rng.int(0, base.length);
    const name = rng.bool() ? base : `${base.slice(0, at)}${rng.pick(SPACES)}${base.slice(at)}`;
    log.push(JSON.stringify(name));
    expect(isServerName(name)).toBe(core(name));
  });
});
