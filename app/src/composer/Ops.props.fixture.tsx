import { host, mount, signal, Storage, Text, View, type InputRef } from "nsh";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Attach } from "../protocol/Attach";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

const AGENT = {
  decl: { id: "claude", name: "Claude", detect: "claude", command: ["claude"] },
  builtin: true,
  found: { id: "claude", path: "/bin/claude", version: { Ok: "1.0" } },
  enabled: { on: true, models: [], manual: [] },
  checks: null,
  fit: "worker",
  checking: false,
  login: false,
} as unknown as AgentInfo;

type Setup = { files: Record<string, string[]>; skills: Record<string, string[]>; commands: { name: string; description: string; hint?: string }[] };

/** The composer over a shared draft store. The test gives the files of each session, the skills of each folder and the commands (`setup`), says when each send and skills list answers, and reads what was asked, sent and answered (`landed`) and the draft and machine open (`at`). */
function Fixture() {
  const setup = signal<Setup>({ files: {}, skills: {}, commands: [] });
  host.on<Setup>("setup", (s) => setup.set(s));
  const key = signal("m:s1");
  const machine = signal("m");
  const mounted = signal(true);
  const folder = signal("A");
  host.on<string>("key", (k) => key.set(k));
  host.on<string>("machine", (m) => machine.set(m));
  host.on<string>("folder", (f) => folder.set(f));
  host.on<boolean>("mounted", (on) => mounted.set(on));
  const state = createComposerState({ store: Storage, machine });
  host.on<string>("replace", (text) => state.setDraft(key(), text));

  let input: InputRef | undefined;
  host.on<number>("caret", (at) => input!.setSelection(at));

  const queries = signal<string[]>([]);
  const lists = signal<string[]>([]);
  const sent = signal<string[]>([]);
  const answers: (() => void)[] = [];
  const sends: { done: (kept?: boolean) => void; fail: (e: Error) => void }[] = [];
  const landed = signal<string[]>([]);
  host.on<number>("answer-skills", (i) => {
    answers[i]();
    landed.set([...landed(), `skills ${i}`]);
  });
  host.on<{ i: number; how: "ok" | "fail" | "kept" }>("answer-send", ({ i, how }) => {
    if (how === "fail") sends[i].fail(new Error("refused"));
    else sends[i].done(how === "kept" ? false : undefined);
    landed.set([...landed(), `${how} send ${i}`]);
  });
  const named = (a: Attach) => (a.kind === "file" ? `file ${a.path}` : a.kind === "skill" ? `skill ${a.name}` : a.kind);
  const log = (id: string, list: () => string[]) => <Text testID={id} accessibilityLabel={JSON.stringify(list())}>{id}</Text>;
  return (
    <View style={{ flex: 1, justifyContent: "flex-end" }}>
      {log("queries", queries)}
      {log("lists", lists)}
      {log("sent", sent)}
      {log("landed", landed)}
      {log("at", () => [key(), machine()])}
      {mounted() ? (
        <Composer
          sessionKey={key}
          height={() => 640}
          inputRef={(ref) => (input = ref)}
          state={state}
          locked={() => !key().startsWith("new:")}
          status={() => "waiting"}
          goal={() => false}
          swarm={() => false}
          agent={() => "claude"}
          model={() => null}
          workflow={() => null}
          agents={() => [AGENT]}
          workflows={() => []}
          online={() => true}
          onGoal={() => {}}
          onSend={(text, attach) => {
            sent.set([...sent(), [text, ...attach.map(named)].join("|")]);
            return new Promise<boolean | void>((done, fail) => sends.push({ done, fail }));
          }}
          commands={() => setup().commands}
          skills={{
            source: folder,
            list: () => {
              const at = folder();
              lists.set([...lists(), at]);
              return new Promise((done) => answers.push(() => done((setup().skills[at] ?? []).map((name) => ({ name, description: `${name} it`, path: `/${at}/${name}`, enabled: true })))));
            },
          }}
          files={(query) => {
            const at = key();
            queries.set([...queries(), query]);
            const entries = (setup().files[at] ?? []).filter((p) => p.toLowerCase().includes(query.toLowerCase())).map((p) => ({ path: p.replace(/\/$/, ""), dir: p.endsWith("/"), changed: false }));
            return new Promise((done) => setTimeout(() => done({ entries, truncated: false }), 30));
          }}
        />
      ) : null}
    </View>
  );
}

mount(() => <Fixture />);
