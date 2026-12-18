import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { Decl } from "../protocol/Decl";
import { buildCustomDecl, loginCommand } from "./agents";

const PIECES = ["a", "Z", "9", "-", "_", "=", " ", "\t", "'", '"', ";", "$", "&", "|", "*", "é", "文", "\u0085", "\ufeff", "\u00a0", "/", ":"];
const text = (rng: Rng, max: number) => Array.from({ length: rng.int(0, max) }, () => rng.pick(PIECES)).join("");

/** Core's `check_decl` (core/src/agents.rs:331-361): word = non-empty ASCII graphic, name trimmed of Unicode White_Space non-empty. */
function coreAccepts(d: Decl): boolean {
  const word = (s: string) => /^[\x21-\x7e]+$/.test(s);
  const params = (p: Decl["main"]) => !p || ((p.mode == null || word(p.mode)) && (p.args ?? []).every((a) => a.length > 0));
  return /^[a-z0-9-]+$/.test(d.id) && /\P{White_Space}/u.test(d.name) && word(d.detect) && d.command.length > 0 && word(d.command[0]) && d.command.every((a) => a.length > 0) && params(d.main) && params(d.worker);
}

/** One token as the agents page's field splitter reads it back: bare when it has no space or quote, else quoted piece by piece. */
const field = (s: string) => (s && !/[\s\x27\x22]/.test(s) ? s : s.split("'").map((p) => `'${p}'`).join(`"'"`));

test("I65 property: buildCustomDecl gives only what Core's check_decl accepts, and every accepted declaration typed into the page comes back", async () => {
  await forAll(1500, (rng, log) => {
    const draft = { id: rng.pick(["ab", "a-1", "A", "", " x ", text(rng, 3)]), name: text(rng, 3), detect: text(rng, 3), command: text(rng, 6), mainMode: text(rng, 2), mainArgs: text(rng, 4), workerMode: rng.pick(["", text(rng, 2)]), workerArgs: rng.pick(["", text(rng, 4)]) };
    log.push(JSON.stringify(draft));
    const decl = buildCustomDecl(draft);
    if (decl) expect(coreAccepts(decl)).toBe(true);

    const words = (n: number, w: () => string) => Array.from({ length: n }, w);
    const graphic = () => Array.from({ length: rng.int(1, 3) }, () => rng.pick(["a", "Z", "'", '"', "=", ";", "$", "-"])).join("");
    const arg = () => text(rng, 3) || "x";
    const params = () => (rng.bool() ? undefined : { ...(rng.bool() ? { mode: graphic() } : {}), ...(rng.bool() ? { args: words(rng.int(1, 3), arg) } : {}) });
    const want: Decl = { id: rng.pick(["ab", "x-9"]), name: text(rng, 3), detect: graphic(), command: [graphic(), ...words(rng.int(0, 2), arg)], main: params(), worker: params() };
    if (!coreAccepts(want)) return;
    log.push(JSON.stringify(want));
    const back = buildCustomDecl({
      id: want.id, name: want.name, detect: want.detect, command: want.command.map(field).join(" "),
      mainMode: want.main?.mode ?? "", mainArgs: (want.main?.args ?? []).map(field).join(" "),
      workerMode: want.worker?.mode ?? "", workerArgs: (want.worker?.args ?? []).map(field).join(" "),
    });
    const tidy = (p: Decl["main"]) => (p && (p.mode || p.args?.length) ? p : undefined);
    expect(back).toEqual({ ...want, name: want.name.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""), main: tidy(want.main), worker: tidy(want.worker) } as Decl);
  });
});

/** POSIX shell words of a line of bare and single-quoted pieces: the text, whether bash reads it as an assignment (`NAME=` or `NAME+=` bare at its head), whether any bare piece holds `=` and whether it is all bare; null when a bare piece holds a character the shell treats specially. */
function shellWords(line: string): { text: string; assign: boolean; eq: boolean; bare: boolean }[] | null {
  const out: { text: string; assign: boolean; eq: boolean; bare: boolean }[] = [];
  const re = /\x27([^\x27]*)\x27|\\(\x27)|([^\s\x27\\]+)|(\s+)/gy;
  let cur: { text: string; head: string; eq: boolean; bare: boolean } | null = null;
  const end = () => cur && out.push({ text: cur.text, assign: /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(cur.head), eq: cur.eq, bare: cur.bare });
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m[4] !== undefined) {
      end();
      cur = null;
    } else {
      if (m[3] !== undefined && !/^[A-Za-z0-9_@%+=:,./-]+$/.test(m[3])) return null;
      if (cur === null) cur = { text: "", head: m[3] ?? "", eq: false, bare: true };
      cur.text += m[1] ?? m[2] ?? m[3];
      cur.eq ||= m[3]?.includes("=") ?? false;
      cur.bare &&= m[3] !== undefined;
    }
    if (re.lastIndex === line.length) break;
  }
  end();
  return re.lastIndex === line.length ? out : null;
}

/** POSIX, bash and zsh reserved words: bare in command position they start a compound command instead of running a program. */
const RESERVED = ["if", "then", "fi", "for", "while", "until", "do", "done", "case", "esac", "in", "elif", "else", "function", "select", "time", "coproc", "repeat", "foreach", "end", "nocorrect", "noglob"];

test("I65 property: the terminal-login command is null iff an env key is not a shell name, else shell-safe and runs the agent command and args with the declared env (V78)", async () => {
  const KEYS = ["A", "_x1", "B2", "PATH", "z", "1A", "a-b", "A=B", "", "\u00e9"];
  await forAll(1500, (rng, log) => {
    const decl: Decl = { id: "x", name: "x", detect: "x", command: [rng.pick(["npx", "A=b", "A+=b", "x+=1", "./a=b", "my agent", "a'b", ...RESERVED]), ...Array.from({ length: rng.int(0, 2) }, () => text(rng, 3))] };
    const env: Record<string, string> = {};
    for (let i = 0; i < rng.int(0, 3); i++) env[rng.pick(KEYS)] = text(rng, 3);
    const args = Array.from({ length: rng.int(0, 3) }, () => rng.pick(["login", "--url=https://x.io/a", "A=1", "B+=2", "if", text(rng, 3)]));
    const line = loginCommand(decl, { args, env });
    log.push(JSON.stringify({ decl: decl.command, env, args }), String(line));
    const named = Object.keys(env).every((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
    expect(line !== null).toBe(named);
    if (line === null) return;
    const words = shellWords(line);
    expect(words !== null).toBe(true);
    const lead = Object.keys(env).length;
    expect(words!.slice(0, lead).every((w) => w.assign)).toBe(true);
    expect(words!.slice(0, lead).map((w) => w.text)).toEqual(Object.entries(env).map(([k, v]) => `${k}=${v}`));
    expect(words!.slice(lead).some((w) => w.eq)).toBe(false);
    expect(words![lead].bare && RESERVED.includes(words![lead].text)).toBe(false);
    expect(words!.slice(lead).map((w) => w.text)).toEqual([...decl.command, ...args]);
  });
});
