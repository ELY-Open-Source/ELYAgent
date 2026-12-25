import { expect } from "nsh/test";
import type { Link } from "./core";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { DeployState } from "../protocol/DeployState";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";

export const SESSION = "s1";
type ReadParams = { thread: string; after?: number | null; before?: number | null; unwatch?: boolean | null };
export const OUTAGE = 60_000;

/** A Core stand-in: threads whose events keep growing, each link pushed the thread it read last, as the real Core does. */
export class FakeCore {
  threads = new Map<string, ThreadEvent[]>();
  links = new Set<FakeLink>();
  now = 0;
  down = false;
  downUntil = 0;
  /** While true, `sessions.list` waits for `answer`. */
  holdList = false;
  /** What `sessions.list` answers. */
  sessions: Session[] = [];
  listed: { link: FakeLink; id: number; params: unknown }[] = [];
  created: { link: FakeLink; id: number; params: unknown }[] = [];
  configs: { link: FakeLink; id: number; params: unknown }[] = [];
  updates: { link: FakeLink; id: number; params: unknown }[] = [];
  goals: { link: FakeLink; id: number; params: unknown }[] = [];
  swarms: { link: FakeLink; id: number; params: unknown }[] = [];
  /** `automations.list` requests; answered with `automationList` unless it is null. */
  automationLists: { link: FakeLink; id: number }[] = [];
  automationList: AutomationEntry[] | null = [];
  /** Answers for the next thread.reads in order: null answers normally; a function gives the frame to send instead, undefined to send nothing, or null to answer normally. */
  faults: (((id: number, params: ReadParams) => unknown) | null)[] = [];
  /** Fails the next unwatch with this error kind. */
  unwatchFails: string | null = null;
  /** The thread.read requests in order. */
  reads: { after: number | null; before: number | null }[] = [];
  /** Most events in one page, as Core caps pages by bytes too. */
  pageSize = 200;
  /** The deploy state each new connection's hello carries. */
  deploy: DeployState | null = null;

  get events(): ThreadEvent[] {
    return this.thread("main");
  }

  thread(name: string): ThreadEvent[] {
    if (!this.threads.has(name)) this.threads.set(name, []);
    return this.threads.get(name)!;
  }

  append(count: number, name = "main"): void {
    const events = this.thread(name);
    for (let i = 0; i < count; i++) {
      const event: ThreadEvent = { seq: events.length + 1, at: this.now, type: "text", text: `e${events.length + 1}` };
      events.push(event);
      for (const link of this.links) if (link.watch === name) link.push({ type: "event", session: SESSION, thread: name, event });
    }
  }

  dial = async (): Promise<Link> => {
    if (this.down && this.now < this.downUntil) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
    this.down = false;
    const link = new FakeLink(this);
    this.links.add(link);
    link.push(this.deploy ? { type: "hello", version: 4, deploy: this.deploy } : { type: "hello", version: 4 });
    return link;
  };

  /** Drops every link; dials fail until `ms` of the injected clock pass. */
  cut(ms: number): void {
    this.down = true;
    this.downUntil = this.now + ms;
    for (const link of this.links) link.end();
    this.links.clear();
  }
}

export class FakeLink implements Link {
  queue: (string | null)[] = [];
  wake: (() => void) | null = null;
  watch: string | null = null;
  closed = false;
  constructor(private core: FakeCore) {}

  push(frame: unknown): void {
    this.queue.push(JSON.stringify(frame));
    this.wake?.();
  }

  end(): void {
    this.queue.push(null);
    this.wake?.();
  }

  async write(data: string): Promise<void> {
    const request = JSON.parse(data) as { id: number; method: string; params?: ReadParams };
    if (request.method === "sessions.list") {
      if (this.core.holdList) this.core.listed.push({ link: this, id: request.id, params: request.params });
      else this.push({ type: "reply", id: request.id, reply: { method: "sessions.list", result: { sessions: this.core.sessions, more: false } } });
      return;
    }
    // Tests tell the link's status themselves.
    if (request.method === "link.get") return;
    if (request.method === "automations.list") {
      this.core.automationLists.push({ link: this, id: request.id });
      if (this.core.automationList) this.push({ type: "reply", id: request.id, reply: { method: "automations.list", result: this.core.automationList } });
      return;
    }
    if (request.method === "session.create") {
      this.core.created.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.update") {
      this.core.updates.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.config") {
      this.core.configs.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.goal") {
      this.core.goals.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.method === "session.swarm") {
      this.core.swarms.push({ link: this, id: request.id, params: request.params });
      return;
    }
    if (request.params?.unwatch) {
      const kind = this.core.unwatchFails;
      if (kind) {
        this.core.unwatchFails = null;
        this.push({ type: "fail", id: request.id, error: { kind, message: "unwatch failed" } });
        return;
      }
      this.watch = null;
      this.push({ type: "reply", id: request.id, reply: { method: "thread.read", result: [] } });
      return;
    }
    const { thread, after, before } = request.params!;
    this.core.reads.push({ after: after ?? null, before: before ?? null });
    const fault = this.core.faults.shift();
    const frame = fault ? fault(request.id, request.params!) : null;
    if (frame !== null) {
      if (frame !== undefined) this.push(frame);
      return;
    }
    const events = this.core.thread(thread);
    const size = this.core.pageSize;
    const page = after != null ? events.filter((e) => e.seq > after).slice(0, size) : events.filter((e) => before == null || e.seq < before).slice(-size);
    this.watch = thread;
    this.push({ type: "reply", id: request.id, reply: { method: "thread.read", result: page } });
  }

  async read(): Promise<string | null> {
    while (!this.queue.length) await new Promise<void>((done) => (this.wake = done));
    return this.queue.shift()!;
  }

  close(): void {
    this.closed = true;
    this.end();
  }
}

export function session(id: string, title: string, rev = 1): Session {
  return { id, dir: "/w", agent: "stub", title, status: "done", goal: false, created: 0, active: 0, rev };
}

export async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise((done) => setTimeout(done, 1));
  expect(check()).toBe(true);
}
