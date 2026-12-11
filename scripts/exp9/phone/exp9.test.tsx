import { expect, open, test } from "nsh/test";

function lines(app: { texts(): string[] }, prefix: string): string[] {
  return app.texts().filter((t) => t.startsWith(prefix));
}

function expectRound(app: { texts(): string[] }, tag: string, want: string[], login: string) {
  const ok = lines(app, `${tag}:ok `).map((l) => l.split(" "));
  console.log(`@@${tag} ${JSON.stringify(ok)}`);
  expect(lines(app, `${tag}:fail`)).toEqual([]);
  expect(ok.map(([, host]) => host).sort()).toEqual([...want].sort());
  for (const [, host, name, peerLogin] of ok) {
    expect(name).toBe(host);
    expect(peerLogin).toBe(login);
  }
}

test("exp9: embedded node reaches every ely- machine, again after the background", async () => {
  const app = await open("./App.tsx");
  await app.waitUntil(() => app.texts().some((t) => t === "start:done" || t.startsWith("error")), { timeout: 120_000 });
  expect(lines(app, "error")).toEqual([]);
  const self = lines(app, "up ")[0];
  console.log(`@@self ${self}`);
  expect(self.split(" ").length).toBe(3);
  const [, ips, login] = self.split(" ");
  expect(ips.length).toBeGreaterThan(0);
  expect(login.length).toBeGreaterThan(0);
  const want = lines(app, "want ")[0].slice(5).split(",");
  expect(new Set(want).size).toBe(3);
  expectRound(app, "start", want, login);
  console.log("@@bg");
  await app.waitUntil(() => app.texts().some((t) => t === "resume1:done" || t.startsWith("error")), { timeout: 240_000 });
  expect(lines(app, "error")).toEqual([]);
  expect(lines(app, "background").length).toBeGreaterThan(0);
  expectRound(app, "resume1", want, login);
}, 420_000);
