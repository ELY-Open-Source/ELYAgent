import { platform, signal } from "nsh";
import { pickSavePath } from "nsh/desktop";
import { t } from "nsh/i18n";
import { ExportFile } from "ely/app";
import { answered, type Block, BlockCache, ENDED, toolTitle } from "../flow/model";
import { type Core, NO_HEAD, opens } from "../net/core";
import { stoppable, wholeThread } from "../net/wholeThread";
import { failureText } from "../panel/files";
import type { Session } from "../protocol/Session";
import type { Step } from "../protocol/Step";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Tool } from "../protocol/Tool";

/** Text the app puts in a line of its own: on one line, its Markdown marks shown as written. */
const inline = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[\\`*_[\]<>#|~&]/g, "\\$&");

type Wait = <T>(begin: () => Promise<T>) => Promise<T>;
/** `text` with what it leaves open closed, a code fence or HTML, so that what comes after it is not taken into it; only text that holds the marks of one is looked into, which `wait` begins. */
const closed = async (text: string, wait: Wait) => (/`{3}|~{3}|</.test(text) ? wait(() => ExportFile.closed(text)) : text);

const two = (n: number) => String(n).padStart(2, "0");
const when = (at: number) => {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

const STATUS = { completed: "flow.plan.step.completed", failed: "tree.state.failed", in_progress: "status.running", pending: "flow.plan.step.pending" } as const satisfies Record<NonNullable<Tool["status"]>, string>;
const step = (s: Step) => `- [${s.status === "completed" ? "x" : " "}] ${inline(s.content)}`;

/** An event without what the export leaves out, so a long turn stays light: a call's output, and all of its input but the words that name it. */
function light(e: ThreadEvent): ThreadEvent {
  if (e.type !== "tool") return e;
  const input = e.input && typeof e.input === "object" && !Array.isArray(e.input) && typeof e.input.description === "string" ? { description: e.input.description } : undefined;
  return { type: "tool", seq: e.seq, at: e.at, id: e.id, title: e.title, status: e.status, input };
}

/** The turns not yet written, more than one while a call begun in them has not ended: their blocks, when each message was sent and with what files, and those calls. */
type Turns = { first: number | null; events: ThreadEvent[]; blocks: BlockCache; sent: Map<string, { at: number; files: readonly string[] }>; open: Set<string> };
const turnsFrom = (first: number | null): Turns => ({ first, events: [], blocks: new BlockCache(), sent: new Map(), open: new Set() });
/** Blocks written at once, so that a turn of any length holds the screen up for some milliseconds at most. */
const SLICE = 500;

/** Writes a thread as Markdown from its events in order, a turn at a time, as a call's result, also after later messages, and a plan's last state come later; the text comes in slices. */
export class Transcript {
  private turns = turnsFrom(null);
  /** The number of the turn that runs. */
  private turn: number | null = null;
  /** The heading what follows stands under. */
  private under: "user" | "agent" | null = null;

  constructor(private readonly agent: string, private readonly wait: Wait = (begin) => begin()) {}

  /** The lines that open the file. */
  head(session: Pick<Session, "title" | "dir" | "created">, model: string | null): string {
    const facts = [`${t("new.dir")}: ${inline(session.dir)}`, `${t("composer.agent")}: ${inline([this.agent, model].filter(Boolean).join(" · "))}`, when(session.created)];
    return `# ${inline(session.title)}\n\n${facts.map((f) => `- ${f}`).join("\n")}\n`;
  }

  /** Takes a page of events; the text of the turns that ended in it. */
  async *add(events: readonly ThreadEvent[]): AsyncGenerator<string> {
    for (const e of events) {
      // Core before `joined` tells a message sent into the turn that runs by the turn's number alone.
      if (opens(e, this.turn) && !(e.type === "user" && e.turn != null && e.turn === this.turn)) {
        this.turn = (e as { turn?: number }).turn ?? null;
        if (!this.turns.open.size) {
          yield* this.end();
          this.turns = turnsFrom(this.turn);
        }
      }
      const { sent, events: kept, open } = this.turns;
      if (e.type === "user") sent.set(`user:${e.seq}`, { at: e.at, files: (e.files ?? []).map((f) => f.name) });
      const call = e.type === "tool" ? e : e.type === "permission" ? e.tool : undefined;
      if (call && ENDED.has(call.status)) open.delete(call.id);
      else if (call?.title != null) open.add(call.id);
      kept.push(light(e));
    }
    this.taken();
  }

  private taken = () => this.turns.blocks.update(this.turns.events, { ...NO_HEAD, turn: this.turns.first });

  /** The text of the turns not yet written, after the last page. */
  async *end(): AsyncGenerator<string> {
    const [all, { sent }] = [this.taken(), this.turns];
    let row = false;
    for (let i = 0; i < all.length; i += SLICE) {
      const out: string[] = [];
      for (const b of all.slice(i, i + SLICE)) {
        const message = sent.get(b.key);
        const text = await this.block(b, message?.files ?? []);
        if (text === null) continue;
        const who = message ? "user" : "agent";
        if (message || this.under !== who) {
          out.push(`\n## ${message ? `${t("composer.input")} · ${when(message.at)}` : inline(this.agent)}\n`);
          this.under = who;
          row = false;
        }
        // Calls in a row are one list.
        const listed = b.type === "tool";
        out.push(`${listed && row ? "" : "\n"}${text}\n`);
        row = listed;
      }
      if (out.length) yield out.join("");
    }
  }

  private async block(b: Block, files: readonly string[]): Promise<string | null> {
    switch (b.type) {
      case "user":
        return [...(b.text.trim() ? [await closed(b.text, this.wait)] : []), ...(files.length ? [files.map((f) => `- ${inline(f)}`).join("\n")] : [])].join("\n\n");
      case "text":
        return b.text.trim() ? closed(b.text, this.wait) : null;
      case "tool":
        return `- ${[inline(toolTitle(b.tool, b.tool.id)), ...(b.tool.status ? [t(STATUS[b.tool.status])] : [])].join(" · ")}`;
      case "plan":
        return `**${t("flow.plan.title")}**\n\n${b.steps.map(step).join("\n")}`;
      case "asked": {
        const asked = b.questions.map((q) => `- ${inline(q.text)}`);
        const said = answered(b).split("\n").filter(Boolean).map((l) => `- ${inline(l)}`);
        const end = b.ended ? `**${t(b.ended === "answered" ? "composer.question.answered" : "composer.question.skipped")}**` : null;
        return [asked.join("\n"), end, said.join("\n")].filter(Boolean).join("\n\n") || null;
      }
      default:
        return null;
    }
  }
}

/** A file name every system takes, from a session's title: no reserved marks, names or ends, and short enough. */
export function fileName(title: string): string {
  // biome-ignore lint: control characters are what is removed
  const name = title.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, " ").replace(/\s+/g, " ").replace(/^[. ]+/, "");
  const cut = [...name].slice(0, 60).join("").replace(/[. ]+$/, "") || "session";
  return `${/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(cut) ? `_${cut}` : cut}.md`;
}

export type ExportState = { at: "busy" } | { at: "done" } | { at: "failed"; reason: string };
/** How long the word that it is done stays. */
const SHOWN = 4_000;

/** Exports sessions as Markdown files, one at a time, read and written page by page; absent on phones, where NSH neither saves nor shares a file. */
export function createExport(deps: { coreFor: (machine: string) => Core | null; names: (machine: string, session: Session) => { agent: string; model: string | null }; onFailed: () => void }) {
  if (!platform.desktop) return undefined;
  const state = signal<ExportState | null>(null);
  /** From the save dialog on until the export ends. */
  const busy = signal(false);
  /** What ends the export under way, from its save dialog on, and its file being written. */
  let ending: AbortController | null = null;
  let writing: Promise<void> | null = null;

  const write = async (core: Core, session: Session, path: string, agent: string, model: string | null, stop: AbortSignal) => {
    const part = await ExportFile.begin(path);
    const { wait, done } = stoppable(stop);
    const text = new Transcript(agent, wait);
    try {
      // Not cut short, as the file may not go while it is written to.
      const put = async (more: string) => {
        stop.throwIfAborted();
        await ExportFile.append(part, more);
      };
      await put(text.head(session, model));
      for await (const page of wholeThread(core, session.id, stop)) for await (const more of text.add(page)) await put(more);
      for await (const more of text.end()) await put(more);
      stop.throwIfAborted();
      await ExportFile.finish(part, path);
    } catch (e) {
      await ExportFile.cancel(part).catch((e: unknown) => console.error(`app: removing the unfinished export failed: ${e}`));
      throw e;
    } finally {
      done();
    }
  };

  const run = async ({ machine, session }: { machine: string; session: Session }): Promise<void> => {
    if (busy()) return;
    busy.set(true);
    const stop = (ending = new AbortController());
    const core = deps.coreFor(machine);
    const closed = () => stop.abort(new Error("connection closed"));
    core?.closing.add(closed);
    try {
      const path = await pickSavePath({ fileName: fileName(session.title), filters: [{ name: "Markdown", extensions: ["md"] }] });
      if (path === null) return;
      // Its Core may be another login's by now.
      if (!core || deps.coreFor(machine) !== core) throw new Error(`machine ${machine} is gone`);
      stop.signal.throwIfAborted();
      const { agent, model } = deps.names(machine, session);
      state.set({ at: "busy" });
      writing = write(core, session, path, agent, model, stop.signal);
      await writing;
      const done = { at: "done" } as const;
      state.set(done);
      setTimeout(() => state() === done && state.set(null), SHOWN);
    } catch (e) {
      console.error(`app: exporting session ${session.id} failed: ${e}`);
      state.set({ at: "failed", reason: failureText(e) });
      deps.onFailed();
    } finally {
      core?.closing.delete(closed);
      [ending, writing] = [null, null];
      busy.set(false);
    }
  };
  return {
    state,
    busy,
    run: (target: { machine: string; session: Session }) => void run(target),
    dismiss: () => state.set(null),
    /** Ends the export under way, one still under its save dialog too, and settles once its unfinished file is gone, as the app quits. */
    stop: async () => {
      ending?.abort(new Error("the app quit"));
      await writing?.catch(() => {});
    },
  };
}
