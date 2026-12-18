import { mount, signal, Storage, Text, View } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Attach } from "../protocol/Attach";
import type { FileEntry } from "../protocol/FileEntry";
import { Input } from "../ui/kit";
import { space } from "../ui/tokens";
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
];
const MANY: FileEntry[] = Array.from({ length: 30 }, (_, i) => ({ path: `src/m${i}.rs`, dir: false, changed: false }));
const COMMANDS = [
  { name: "review", description: "Review the current changes" },
  { name: "compact", description: "Summarize the conversation" },
];

/** A session on `seeing` (images) or `blind`; `draft` is a new session, `nofiles` fails the folder listing, `tight` is a 320×640 phone with its header over a 312 pt keyboard, `short` a 260 pt composer, `refuse` a send Core refuses. */
function App() {
  const scenario = signal("");
  const sent = signal("-");
  const lists = signal(0);
  const asked = signal("");
  const state = createComposerState();
  Storage.getItem("scenario").then((v) => scenario.set(v ?? ""));
  const show = (text: string, attach: Attach[]) =>
    `${text}|${attach.map((a) => (a.kind === "image" ? `image:${a.mime}:${a.name}:${a.data.length}` : a.kind === "file" ? `file:${a.path}` : `skill:${a.name}`)).join(",")}`;
  return (
    <View style={{ flex: 1, gap: space(2), paddingTop: scenario() === "tight" ? 24 : 0, paddingBottom: scenario() === "tight" ? 312 : 0 }}>
      {scenario() === "tight" ? <View testID="header" style={{ height: 56 }} /> : null}
      <View style={{ flex: 1, minHeight: 0, justifyContent: "flex-end", gap: space(2) }}>
        <Input testID="elsewhere-input" accessibilityLabel="elsewhere" value="" onChange={() => {}} style={{ height: space(6) }} />
        <View testID="blind" role="button" onPress={() => scenario.set("blind")} style={{ height: space(6) }} />
        <View testID="grow" role="button" onPress={() => state.setDraft("m:s", "x".repeat(1_800_000))} style={{ height: space(6) }} />
        <Text testID="sent">{sent().slice(0, 200)}</Text>
        <Text testID="lists">{String(lists())}</Text>
        <Text testID="asked">{`asked:${asked()}`}</Text>
      </View>
      <Composer
        sessionKey={() => "m:s"}
        compact={() => scenario() === "tight"}
        height={() => (scenario() === "tight" ? 640 - 24 - 312 - 56 - 2 * space(2) : scenario() === "short" ? 260 : 640)}
        state={state}
        locked={() => scenario() !== "draft"}
        status={() => "waiting"}
        goal={() => false}
        swarm={() => false}
        agent={() => (scenario() === "blind" ? "blind" : "seeing")}
        model={() => "m"}
        workflow={() => null}
        agents={() => [agent("seeing", true), agent("blind", false)]}
        workflows={() => []}
        online={() => true}
        onSend={(text, attach) => {
          if (scenario() === "refuse") return Promise.reject(new Error("image signature does not match image/png"));
          sent.set(show(text, attach));
          return Promise.resolve();
        }}
        onGoal={() => {}}
        commands={() => COMMANDS}
        context={() => (scenario() === "full" ? { used: 190_000, size: 200_000 } : scenario() === "priced" ? { used: 84_000, size: 200_000, cost: { amount: 1.25, unit: "USD" } } : { used: 84_000, size: 200_000 })}
        files={(query) => {
          lists.set(lists() + 1);
          asked.set(query);
          if (scenario() === "nofiles") return Promise.reject(new Error("files.find failed"));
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
