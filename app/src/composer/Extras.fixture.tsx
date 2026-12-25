import { host, mount, signal, Storage, Text, View, type InputRef } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Attach } from "../protocol/Attach";
import type { FileEntry } from "../protocol/FileEntry";
import { Input } from "../ui/kit";
import { space } from "../ui/tokens";
import type { SendKey } from "../commands/shortcuts";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

const caps = (image: boolean) => ({ resume: false, fork: false, image, resource: true, modes: [], auth: [] });
const agent = (id: string, image: boolean): AgentInfo => ({
  decl: { id, name: id, detect: id, command: [id] },
  builtin: true,
  found: { id, path: `/bin/${id}`, version: { Ok: "1.0" } },
  enabled: { on: true, models: ["m"], manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
  caps: caps(image),
});
const FILES: FileEntry[] = [
  { path: "src", dir: true, changed: false },
  { path: "src/main.rs", dir: false, changed: true },
  { path: "src/lib.rs", dir: false, changed: false },
  { path: "README.md", dir: false, changed: false },
  { path: "notes", dir: false, changed: false },
  { path: "notes old", dir: true, changed: false },
];
const MANY: FileEntry[] = Array.from({ length: 30 }, (_, i) => ({ path: `src/m${i}.rs`, dir: false, changed: false }));
const COMMANDS = [
  { name: "review", description: "Review the current changes", hint: "<path>" },
  { name: "compact", description: "Summarize the conversation" },
];

const SENT = [{ seq: 5, text: "first" }, { seq: 9, text: "second\nline two" }, { seq: 12, text: "third" }];

/** How often the composer read a model's name and an attached image's bytes; host `count` shows both, host `counted` attaches the image and gives the agent 50 models. */
const reads = { names: 0, bytes: 0 };
const NAMED: AgentInfo[] = [{ ...agent("seeing", true), enabled: { on: true, models: Array.from({ length: 50 }, (_, i) => `m${i}`), manual: [] }, catalog: { current: null, levels: [], models: Array.from({ length: 50 }, (_, i) => ({ id: `m${i}`, get name() { return (reads.names++, `Model ${i}`); } })) } }];
const COUNTED = { id: "counted", name: "a.png", attach: { kind: "image" as const, mime: "image/png", name: "a.png", get data() { return (reads.bytes++, "AAAA"); } } };

/** A session on `seeing` (images) or `blind`; `draft` is a new session, `nofiles` fails the folder listing, `tight` is a 320×640 phone with its header over a 312 pt keyboard, `short` a 260 pt composer, `refuse` a send Core refuses, `two` a second session `m:t` (host `switch`) whose files differ and whose `m:s` lists after the first answer on host `answer`, `hold` a send that ends on host `release`, `skills-fail` a failed skills list, `skills-slow` one that answers on host `answer` for folder A (host `folder` moves to B, whose skill is `lint`; `unlisted` makes the skills source null, as while a machine is offline), `twins` an agent with two commands of one name, `create` a send from a new session that opens the next new session on machine `n`, `moved` one whose draft moved to machine `n` before the reply (it resolves false); host `new` opens the next new session. */
function App() {
  const counted = signal(false);
  const count = signal("");
  const scenario = signal("");
  const sent = signal("-");
  const lists = signal(0);
  const asked = signal("");
  const machine = signal("m");
  /** With `held-store` stored, the stored drafts are read once host `load` says so. */
  let load = () => {};
  const asleep = new Promise<void>((done) => (load = done));
  host.on("load", () => load());
  const state = createComposerState({ store: { getItem: (k) => Storage.getItem(k), setItem: (k, v) => Storage.setItem(k, v), removeItem: (k) => Storage.removeItem(k), keys: async () => (await Storage.getItem("held-store") ? await asleep : undefined, Storage.keys()) }, machine });
  /** Host `hold-read` keeps every image read waiting, `read` lets them all go. */
  let read = () => {};
  host.on("hold-read", () => {
    const gate = new Promise<void>((done) => (read = done));
    const real = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      await gate;
      return real.call(this);
    };
  });
  host.on("read", () => read());
  const key = signal("m:s");
  host.on("counted", () => (scenario.set("draft"), counted.set(true), state.setChips(key(), [COUNTED])));
  host.on("count", () => count.set(`names:${reads.names} bytes:${reads.bytes}`));
  let fresh = 0;
  host.on("new", () => {
    const from = key().startsWith("new:") ? { key: key(), machine: machine() } : null;
    state.renew(`new:${++fresh}`, from);
    key.set(`new:${fresh}`);
  });
  host.on("attach", () => state.setChips(key(), [...state.chips(key()), { id: "shot", name: "shot.png", attach: { kind: "image", mime: "image/png", name: "shot.png", data: "AAAA" } }, { id: "tidy", name: "tidy", attach: { kind: "skill", name: "tidy" } }]));
  host.on("switch", () => key.set(key() === "m:s" ? "m:t" : "m:s"));
  host.on("replace", (text) => state.setDraft(key(), String(text)));
  let release = () => {};
  host.on("release", () => release());
  let answer = () => {};
  const folder = signal<string | null>("A");
  host.on("folder", () => folder.set("B"));
  host.on("unlisted", () => folder.set(null));
  host.on("answer", () => answer());
  Storage.getItem("scenario").then((v) => scenario.set(v ?? ""));
  let input: InputRef | undefined;
  host.on<number>("caret", (at) => input!.setSelection(at));
  const older = signal(false);
  host.on("older", () => older.set(true));
  const dir = signal<string | null>(null);
  const away = signal(false);
  const branch = signal<string | null>("feature/relay-backoff");
  host.on<string | null>("branch", (name) => branch.set(name));
  Storage.getItem("dir").then((v) => dir.set(v));
  host.on<string>("dir", (path) => dir.set(path));
  Storage.getItem("away").then((v) => away.set(v !== null));
  const sendKey = signal<SendKey | null>(null);
  Storage.getItem("sendKey").then((v) => sendKey.set(v as SendKey | null));
  const show = (text: string, attach: Attach[]) =>
    `${text}|${attach.map((a) => (a.kind === "image" ? `image:${a.mime}:${a.name}:${a.data.length}` : a.kind === "file" ? `file:${a.path}` : `skill:${a.name}`)).join(",")}`;
  return (
    <View style={{ flex: 1, gap: space(2), paddingTop: scenario() === "tight" ? 24 : 0, paddingBottom: scenario() === "tight" ? 312 : scenario() === "landscape" ? 220 : 0 }}>
      {scenario() === "tight" ? <View testID="header" style={{ height: 56 }} /> : null}
      <View style={{ flex: 1, minHeight: 0, justifyContent: "flex-end", gap: space(2) }}>
        <Input testID="elsewhere-input" accessibilityLabel="elsewhere" value="" onChange={() => {}} style={{ height: space(6) }} />
        <View testID="blind" role="button" onPress={() => scenario.set("blind")} style={{ height: space(6) }} />
        <View testID="grow" role="button" onPress={() => state.setDraft("m:s", "x".repeat(1_800_000))} style={{ height: space(6) }} />
        <Text testID="sent">{sent().slice(0, 200)}</Text>
        <Text testID="count">{count()}</Text>
        <Text testID="lists">{`lists:${lists()}`}</Text>
        <Text testID="asked">{`asked:${asked()}`}</Text>
      </View>
      <Composer
        sessionKey={key}
        compact={() => scenario() === "tight" || scenario() === "landscape"}
        height={() => (scenario() === "tight" ? 640 - 24 - 312 - 56 - 2 * space(2) : scenario() === "landscape" ? 390 - 220 : scenario() === "short" ? 260 : 640)}
        error={() => (scenario() === "landscape" ? ["one", "two", "three", "four", "five", "six"].join("\n") : null)}
        state={state}
        locked={() => scenario() !== "draft"}
        status={() => "waiting"}
        goal={() => false}
        swarm={() => false}
        agent={() => (scenario() === "blind" ? "blind" : "seeing")}
        model={() => (scenario().startsWith("long-model") ? "a-model-with-a-rather-long-name-1m" : "m")}
        workflow={() => null}
        agents={() => (counted() ? NAMED : [agent("seeing", true), agent("blind", false)])}
        workflows={() => []}
        online={() => true}
        onSend={(text, attach) => {
          if (scenario() === "refuse") return Promise.reject(new Error("image signature does not match image/png"));
          sent.set(show(text, attach));
          if (scenario() === "create" && key().startsWith("new:")) (key.set(`new:${++fresh}`), machine.set("n"));
          if (scenario() === "moved" && key().startsWith("new:")) return (machine.set("n"), Promise.resolve(false));
          return scenario() === "hold" ? new Promise<void>((done) => (release = done)) : Promise.resolve();
        }}
        onGoal={() => {}}
        sendKey={sendKey}
        inputRef={(r) => (input = r)}
        commands={() => (scenario() === "twins" ? [COMMANDS[0], { ...COMMANDS[0], description: "The other one" }, COMMANDS[1]] : COMMANDS)}
        skills={{
          source: folder,
          list: () => {
            if (scenario() === "skills-fail") return Promise.reject(new Error("skills.list failed"));
            const list = folder() === "A" ? [{ name: "tidy", description: "Tidy the code", path: "/A/tidy", enabled: true }, { name: "fix bug", description: "Fix one bug", path: "/A/fix", enabled: true }] : [{ name: "lint", description: "Lint the code", path: "/B/lint", enabled: true }];
            return scenario() === "skills-slow" && folder() === "A" ? new Promise((done) => (answer = () => done(list))) : Promise.resolve(list);
          },
        }}
        place={() => (dir() === null ? null : { dir: dir()!, local: !away() })}
        branch={() => (dir() === null ? null : branch())}
        sent={() => (older() ? [{ seq: 1, text: "zeroth" }, { seq: 2, text: "nearly" }, ...SENT] : SENT)}
        context={() => (scenario() === "full" || scenario() === "full-draft" || scenario() === "long-model-full" ? { used: 190_000, size: 200_000 } : scenario() === "priced" ? { used: 84_000, size: 200_000, cost: { amount: 1.25, unit: "USD" } } : { used: 84_000, size: 200_000 })}
        files={(query) => {
          lists.set(lists() + 1);
          asked.set(query);
          if (scenario() === "nofiles") return Promise.reject(new Error("files.find failed"));
          if (key() === "m:t") return Promise.resolve({ entries: [{ path: "t/m.rs", dir: false, changed: false }], truncated: false });
          if (scenario() === "two" && lists() > 1) return new Promise((done) => (answer = () => done({ entries: FILES, truncated: false })));
          const all = scenario() === "tight" || scenario() === "short" ? MANY : FILES;
          const hits = all.filter((f) => f.path.toLowerCase().includes(query.toLowerCase()));
          const found = { entries: [...hits.filter((f) => f.changed), ...hits.filter((f) => !f.changed)], truncated: false };
          return new Promise((done) => setTimeout(() => done(found), scenario() === "slow" && (query === "main" || query === "") ? 3000 : 0));
        }}
      />
    </View>
  );
}

mount(() => <App />);
