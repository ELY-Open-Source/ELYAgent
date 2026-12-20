import type { Frame } from "../protocol/Frame";
import type { Session } from "../protocol/Session";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import type { Link } from "./core";
import type { MobileStorage } from "./mobile";

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export class MemoryStorage implements MobileStorage {
  readonly data = new Map<string, string>();
  failSet: Error | null = null;
  async getItem(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async setItem(key: string, value: string): Promise<void> {
    if (this.failSet) throw this.failSet;
    this.data.set(key, value);
  }
}

export class FakeLink implements Link {
  private readonly incoming: (string | null)[] = [];
  private waiter: ((v: string | null) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  constructor(
    private readonly sessions: Session[] = [],
    private readonly events: ThreadEvent[] = [],
  ) {}

  push(frame: Frame) {
    this.deliver(JSON.stringify(frame));
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    this.deliver(null);
  }

  private deliver(item: string | null) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(item);
    } else {
      this.incoming.push(item);
    }
  }

  async write(data: string): Promise<void> {
    if (this.closed) throw new Error("closed");
    this.sent.push(data);
    const req = JSON.parse(data) as {
      id: number;
      method: string;
      params?: { after?: number | null; unwatch?: boolean | null };
    };
    if (req.method === "sessions.list") {
      this.push({ type: "reply", id: req.id, reply: { method: "sessions.list", result: { sessions: this.sessions, more: false } } });
    } else if (req.method === "thread.read") {
      const after = req.params?.after ?? null;
      const result = req.params?.unwatch ? [] : after === null ? [...this.events] : this.events.filter((e) => e.seq > after);
      this.push({ type: "reply", id: req.id, reply: { method: "thread.read", result } });
    }
  }

  async read(): Promise<string | null> {
    if (this.incoming.length) return this.incoming.shift()!;
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  close() {
    this.end();
  }
}

export async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
