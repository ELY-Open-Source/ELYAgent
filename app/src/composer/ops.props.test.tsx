import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { FileEntry } from "../protocol/FileEntry";
import type { SkillEntry } from "../protocol/SkillEntry";
import { matchCommands, matchFiles, mention, mentioned, slashOpen, trigger } from "./Suggest";

const FILES: Record<string, string[]> = { "m:s1": ["src/", "src/main.rs", "src/lib.rs", "notes", "notes old/", "README.md"], "m:s2": ["t/", "t/m.rs", "t/notes"] };
const SKILLS: Record<string, string[]> = { A: ["tidy", "fix bug", "note"], B: ["lint", "note"] };
const COMMANDS = [
  { name: "review", description: "Review the changes", hint: "<path>" },
  { name: "compact", description: "Summarize" },
];
const list = (app: App, id: string) => JSON.parse(app.accessibility(`id:${id}`)!.label!) as string[];

/** Runs of steps that came to grief before and that chance seldom strings together. */
const RUNS = [
  ["type: @", "switch", "type: @", "switch"],
  ["switch", "replace:@", "replace:/"],
  ["type: @", "burst"],
  ["type: @", "burst"],
  ["type: @", "pick", "answer:ok", "send", "type:more ", "answer:ok", "type:x", "send"],
  ["replace:/", "folder", "skills:new", "skills:old"],
];
/** One session's draft: its text, the paths the menu wrote in it, its skill chips by when they were picked, and how often it changed. */
type Draft = { text: string; paths: string[]; skills: { name: string; id: number }[]; edits: number };
type Out = { at: number; key: string; edits: number; skills: number[] };

/** Holds how the composer wires and times what `Suggest` works out: which word asks, what matches it and what a pick writes come from `Suggest` itself here, and `suggest.props` holds those to models written apart. */
test("I63, I79, I80 property (wiring and timing): over typing, picking, closing, switching sessions and folders, leaving and coming back, and sends that answer late, the composer keeps each session's text, shows the menu that the text, session and folder of the moment ask for, with hints and headings, asks once per pause, and sends and clears exactly what the draft held as it was sent", async () => {
  const seen = tally("a file picked", "a folder picked", "a command picked", "a skill picked", "a word closed by Escape", "the session switched with a menu open", "the folder changed with the / menu open", "an old skills list lands late", "left and came back", "a send lands on the draft it took", "a send lands after the draft changed", "a send refused", "a sent message with a file", "a sent message with a skill", "a burst asked as one", "Skills heads the menu alone");
  await forAll(12, async (rng, log) => {
    const app = await open("./Ops.props.fixture.tsx", { width: 900, height: 700, platform: "windows", host: {}, clock: {} });
    await app.host.send("setup", { files: FILES, skills: SKILLS, commands: COMMANDS });
    app.clock!.pause();
    const drafts = new Map<string, Draft>(["m:s1", "m:s2"].map((k) => [k, { text: "", paths: [], skills: [], edits: 0 }]));
    let key = "m:s1";
    let mounted = true;
    let folder = "A";
    /** The word Escape closed, until the text or the session changes. */
    let closed: { text: string; start: number } | null = null;
    /** Every skills list asked, by folder; the newest is the one shown, once answered. */
    const asks: string[] = [];
    const answered = new Set<number>();
    let source: string | null = null;
    /** The composer holds a caret of its own since a pick or a key press in this session. */
    let placed = false;
    const sent: string[] = [];
    const out: Out[] = [];
    let picks = 0;
    /** What comes next by plan: runs of steps chance seldom strings together. */
    let plan: string[] = [];
    const now = () => drafts.get(key)!;
    const same = (what: string, got: unknown, want: unknown) => expect([log.join(), what, got]).toEqual([log.join(), what, want]);
    const write = (d: Draft, text: string) => {
      if (d.text === text) return;
      d.text = text;
      d.paths = mentioned(text, d.paths);
      d.edits++;
      if (d === now()) closed = null;
    };
    /** A slash at the text's start asks for the folder's skills, again whenever that starts anew or the folder changes. */
    const settle = () => {
      const next = mounted && now().text.startsWith("/") ? folder : null;
      if (next !== null && next !== source) asks.push(next);
      source = next;
    };
    const known = () => (answered.has(asks.length - 1) ? SKILLS[asks[asks.length - 1]].map((name) => ({ name }) as unknown as SkillEntry) : ("loading" as const));
    const word = () => {
      const w = trigger(now().text, now().text.length, now().paths);
      return w && closed && closed.text === now().text && closed.start === w.start ? null : w;
    };
    const menu = () => {
      const w = word();
      return !mounted || !w || (w.kind === "command" && !slashOpen(w.query, COMMANDS, known())) ? null : w;
    };
    const rows = () => {
      const w = menu();
      if (!w) return { first: [] as string[], skills: [] as string[] };
      if (w.kind === "file") {
        const found = FILES[key].filter((p) => p.toLowerCase().includes(w.query.toLowerCase())).map((p) => ({ path: p.replace(/\/$/, ""), dir: p.endsWith("/"), changed: false }) as FileEntry);
        return { first: matchFiles(found, w.query), skills: [] };
      }
      const s = known();
      return { first: /\s/.test(w.query) ? [] : matchCommands(COMMANDS, w.query).map((c) => c.name), skills: s === "loading" ? [] : matchCommands(s, w.query).map((k) => k.name) };
    };
    const type = async (text: string) => {
      await app.type("id:composer-input", text);
      write(now(), now().text + text);
      settle();
    };

    const typed = () => (app.count("id:composer-input") ? (app.value("id:composer-input") ?? "") : null);
    const up = (kind: "file" | "command") => app.count(`id:composer-suggest:${kind}`) > 0;
    const landed = () => list(app, "landed").at(-1);

    for (let step = 0; step < 40; step++) {
      const d = now();
      const prior = { text: typed(), file: up("file"), command: up("command"), lists: list(app, "lists").length, sent: list(app, "sent").length };
      /** Situations this step may have reached, read off the app once it is held to the model. */
      const met: [Parameters<typeof seen.saw>[0], () => unknown][] = [];
      const shown = rows();
      // An open menu is mostly used, a long text mostly started over.
      const open = menu();
      const likely = open && rng.int(0, 2) !== 0 ? (open.kind === "command" && known() === "loading" ? "skills:new" : "pick") : !open && d.text.length > 12 && rng.bool() ? "replace" : null;
      if (!plan.length && rng.int(0, 5) === 0) plan = rng.pick(RUNS).slice();
      const next: string = !mounted ? "mount" : plan.shift() ?? likely ?? rng.pick(["type", "type", "type", "burst", "burst", "back", "pick", "pick", "pick", "escape", "replace", "switch", "leave", "folder", "skills", "skills", "send", "send", "answer"]);
      const [op, aim] = next.split(":");
      if (op === "type") {
        const text = aim ? aim : d.text === "" ? rng.pick(["/", "/", "/no", "/re", "@", "see @"]) : rng.pick([" ", "x", " @", " more", "@"]);
        log.push(`type "${text}"`);
        await type(text);
      } else if (op === "burst") {
        const text = rng.pick(["not", "src", "note"]);
        const [was, before] = [menu(), list(app, "queries").length];
        log.push(`burst "${text}"`);
        for (const c of text) {
          await type(c);
          await app.clock!.runFor(8);
        }
        await app.clock!.runFor(300);
        // The first query goes at once, keys typed while it is out go as one.
        const asked = list(app, "queries").slice(before);
        if (menu()?.kind === "file") same(`queries ${asked}`, [asked.length <= (was?.kind === "file" ? 1 : 2), asked[asked.length - 1]], [true, menu()!.query]);
        seen.saw("a burst asked as one", prior.file && up("file") && asked.length === 1);
      } else if (op === "back") {
        if (!d.text) continue;
        log.push("backspace");
        await app.type("id:composer-input", "");
        await app.keyboard.press("backspace");
        placed = true;
        write(d, d.text.slice(0, -1));
        settle();
      } else if (op === "pick") {
        const from = [...shown.first.map((r) => ["suggest", r] as const), ...shown.skills.map((r) => ["suggest-skill", r] as const)];
        if (!from.length) continue;
        const [kind, value] = shown.skills.length && !aim && rng.bool() ? (["suggest-skill", rng.pick(shown.skills)] as const) : aim ? (from.find(([, v]) => v === aim) ?? ["", ""]) : rng.pick(from);
        if (!kind) {
          plan = [];
          continue;
        }
        log.push(`pick ${kind} ${value}`);
        await app.press(`id:${kind}:${value}`);
        placed = true;
        const w = word()!;
        if (kind === "suggest-skill") met.push(["a skill picked", () => prior.text !== "" && typed() === "" && app.count(`id:attachment:${value}`) > 0]);
        else if (w.kind === "command") met.push(["a command picked", () => typed() !== prior.text && typed() === `/${value} `]);
        else met.push([value.endsWith("/") ? "a folder picked" : "a file picked", () => typed() !== prior.text && typed()!.includes(`@${value}`)]);
        if (kind === "suggest-skill") {
          d.skills = [...d.skills.filter((s) => s.name !== value), { name: value, id: ++picks }];
          // Picked again while the message it went with is out.
          if (!plan.length && rng.int(0, 3) !== 0) plan = ["answer:ok", "type:go", "send", "replace:/", "skills:new", `pick:${value}`, "answer:ok", "type:on", "send"];
          write(d, "");
        } else if (w.kind === "command") write(d, `/${value} `);
        else {
          const paths = d.paths.includes(value) ? d.paths : [...d.paths, value];
          if (paths !== d.paths) d.edits++;
          d.paths = paths;
          write(d, mention(d.text, w, value).text);
          // Its word given to a folder whose name goes on from it, then the folder's slash deleted.
          if (value === "notes" && rng.int(0, 3) !== 0) plan = ["back", "pick:notes old/", "back", "answer:ok", "send"];
        }
        settle();
      } else if (op === "escape") {
        const w = menu();
        if (!w) continue;
        log.push("escape");
        await app.type("id:composer-input", "");
        await app.keyboard.press("escape");
        closed = { text: d.text, start: w.start };
        met.push(["a word closed by Escape", () => (prior.file || prior.command) && !up("file") && !up("command") && typed() === prior.text]);
      } else if (op === "replace") {
        const text = aim ?? rng.pick(["/", "@no", "@", "/no", ""]);
        log.push(`replace "${text}"`);
        // Swapped in one go while the caret is known to be at the end, else cleared and typed.
        if (!placed) await app.host.send("replace", text);
        else {
          if (d.text) await app.clear("id:composer-input");
          write(d, "");
          settle();
          if (text) await app.type("id:composer-input", text);
        }
        write(d, text);
        settle();
      } else if (op === "switch") {
        met.push(["the session switched with a menu open", () => (prior.file || prior.command) && typed() !== prior.text]);
        key = key === "m:s1" ? "m:s2" : "m:s1";
        closed = null;
        log.push(key);
        await app.host.send("key", key);
        placed = false;
        settle();
      } else if (op === "leave" || op === "mount") {
        mounted = op === "mount";
        met.push(["left and came back", () => prior.text === null && typed()]);
        closed = null;
        log.push(op);
        await app.host.send("mounted", mounted);
        placed = false;
        settle();
      } else if (op === "folder") {
        met.push(["the folder changed with the / menu open", () => prior.command && list(app, "lists").length > prior.lists]);
        folder = folder === "A" ? "B" : "A";
        log.push(`folder ${folder}`);
        await app.host.send("folder", folder);
        settle();
      } else if (op === "skills") {
        const waiting = asks.map((_, i) => i).filter((i) => !answered.has(i));
        if (!waiting.length) continue;
        const i = aim === "old" ? waiting[0] : aim || rng.bool() ? waiting[waiting.length - 1] : rng.pick(waiting);
        log.push(`skills of ask ${i}, ${asks[i]}`);
        met.push(["an old skills list lands late", () => landed() === `skills ${i}` && i < list(app, "lists").length - 1]);
        await app.host.send("answer-skills", i);
        answered.add(i);
      } else if (op === "send") {
        if (!d.text.trim() || out.some((o) => o.key === key)) continue;
        log.push("send");
        await app.press("id:composer-send");
        out.push({ at: sent.length, key, edits: d.edits, skills: d.skills.map((s) => s.id) });
        for (const kind of ["file", "skill"] as const) met.push([`a sent message with a ${kind}`, () => list(app, "sent").slice(prior.sent).some((s) => s.includes(`|${kind} `))]);
        sent.push([d.text, ...d.paths.filter((p) => !p.endsWith("/")).map((p) => `file ${p}`), ...d.skills.map((s) => `skill ${s.name}`)].join("|"));
      } else {
        if (!out.length) continue;
        const o = out.splice(aim ? Math.max(0, out.findIndex((o) => o.key === key)) : rng.int(0, out.length - 1), 1)[0];
        const how = !aim && rng.int(0, 3) === 0 ? "fail" : "ok";
        log.push(`${how} send ${o.at}`);
        await app.host.send("answer-send", { i: o.at, how });
        const took = list(app, "sent")[o.at].split("|")[0];
        const here = () => o.key === key && prior.text && landed() === `${how} send ${o.at}`;
        if (how === "fail") met.push(["a send refused", () => here() && typed() === prior.text]);
        if (how === "ok") {
          const from = drafts.get(o.key)!;
          met.push(["a send lands on the draft it took", () => here() && prior.text === took && typed() === ""]);
          met.push(["a send lands after the draft changed", () => here() && prior.text !== took && typed() === prior.text]);
          if (from.edits === o.edits) write(from, "");
          from.skills = from.skills.filter((s) => !o.skills.includes(s.id));
        }
        settle();
      }
      await app.clock!.runFor(400);
      const sorted = (s: string) => {
        const [text, ...rest] = s.split("|");
        return [text, ...rest.sort()];
      };
      same("sent", list(app, "sent").map(sorted), sent.map(sorted));
      same("skills asked", list(app, "lists"), asks);
      if (!mounted) continue;
      same("text", app.value("id:composer-input") ?? "", now().text);
      const m = menu();
      same("menu", ["file", "command"].filter((k) => app.count(`id:composer-suggest:${k}`) > 0), m ? [m.kind] : []);
      const { first, skills } = rows();
      const every = [...new Set([...Object.values(FILES).flat(), ...COMMANDS.map((c) => c.name)])];
      same("rows", every.filter((r) => app.count(`id:suggest:${r}`) > 0).sort(), [...first].sort());
      same("skill rows", ["tidy", "fix bug", "note", "lint"].filter((r) => app.count(`id:suggest-skill:${r}`) > 0).sort(), [...skills].sort());
      for (const [name, reached] of met) seen.saw(name, reached());
      if (m?.kind !== "command") continue;
      same("the command's hint", app.count("id:suggest-hint:review"), first.includes("review") ? 1 : 0);
      const part = known() === "loading" || skills.length > 0;
      // The heading over the rows names what they are: Skills alone when no command shows.
      same("headings", ["Commands", "Skills"].filter((h) => app.count(`id:composer-suggest:command >> text:${h}`) === 1), first.length ? ["Commands", ...(part ? ["Skills"] : [])] : [part ? "Skills" : "Commands"]);
      if (part && !first.length) same("Skills heads the menu, outside the rows that scroll", app.count("id:composer-suggest-rows >> text:Skills"), 0);
      seen.saw("Skills heads the menu alone", app.count("id:composer-suggest:command >> text:Skills") === 1 && app.count("id:composer-suggest:command >> text:Commands") === 0);
    }
    app.dispose();
  });
  seen.all();
}, 300_000);

test("I82 property: a new session's draft set aside stays stored and comes back in the next one; a sent one leaves storage at once, whether the next new session opened first or the draft moved to another machine meanwhile, and a refused one stays", async () => {
  const seen = tally("set aside with a text", "sent with no other opened", "the next opened first", "refused", "moved to another machine", "left and came back");
  await forAll(16, async (rng, log) => {
    const app = await open("./Ops.props.fixture.tsx", { width: 900, height: 700, platform: "windows", host: {}, clock: {} });
    app.clock!.pause();
    let n = 1;
    let sends = 0;
    let text = "";
    const same = (what: string, got: unknown, want: unknown) => expect([log.join(), what, got]).toEqual([log.join(), what, want]);
    const stored = (m = "m") => app.storage()[`draft:${m}:new`] ?? "";
    await app.host.send("key", `new:${n}`);
    const typed = () => (app.count("id:composer-input") ? (app.value("id:composer-input") ?? "") : null);
    for (let step = 0; step < 14; step++) {
      const [key, machine] = list(app, "at");
      const [before, kept] = [typed(), stored()];
      let away = false;
      const op = text && rng.bool() ? rng.pick(["aside", "send", "send"]) : rng.pick(["type", "aside", "leave"]);
      if (op === "type") {
        const word = rng.pick(["fix ", "the ", "build "]);
        log.push(`type ${word}`);
        await app.type("id:composer-input", word);
        text += word;
        await app.clock!.runFor(500);
      } else if (op === "leave") {
        log.push("leave and return");
        await app.host.send("mounted", false);
        away = typed() === null;
        await app.host.send("mounted", true);
      } else if (op === "aside") {
        log.push("another new session");
        await app.host.send("key", `new:${++n}`);
        await app.clock!.runFor(500);
      } else {
        const how = rng.pick(["ok", "created", "fail", "kept"] as const);
        log.push(`send, ${how}`);
        await app.press("id:composer-send");
        same("sent", list(app, "sent")[sends], text);
        if (how === "created") await app.host.send("key", `new:${++n}`);
        if (how === "kept") await app.host.send("machine", "n");
        await app.host.send("answer-send", { i: sends++, how: how === "created" ? "ok" : how });
        // At once: a quit right after a send must not bring the text back.
        same(how === "fail" ? "a refused draft stays stored" : "a sent draft is no longer stored", stored(), how === "fail" ? text : "");
        const [keyNow, machineNow] = list(app, "at");
        const gone = kept && !stored();
        seen.saw("sent with no other opened", gone && keyNow === key && machineNow === machine);
        seen.saw("the next opened first", gone && keyNow !== key);
        seen.saw("moved to another machine", gone && machineNow !== machine);
        seen.saw("refused", kept && stored() === kept && list(app, "landed").at(-1)!.startsWith("fail"));
        if (how === "kept") return;
        if (how !== "fail") text = "";
        await app.clock!.runFor(500);
      }
      same("text", app.value("id:composer-input") ?? "", text);
      same("stored", stored(), text);
      seen.saw("left and came back", away && before && typed() === before);
      seen.saw("set aside with a text", op === "aside" && before && typed() === before && list(app, "at")[0] !== key);
    }
    app.dispose();
  });
  seen.all();
}, 120_000);
