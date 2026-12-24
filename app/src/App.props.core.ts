import { host } from "nsh";
import { connect } from "websocket";
import { Core, type Dial, type Link } from "./net/core";

/** Stands in for the WebSocket of every Core the app dials, so a test plays Core: `connect`, stubbed by the test, gives the address dialed; each request goes to it as `ask:` with its link and machine, and host `frames` answers on a link or, by machine, on its newest; `cut` ends a machine's links. */
const links = new Map<number, { machine: string; push: (frame: string | null) => void }>();
let made = 0;
const ask = (what: object) => void connect(`ask:${JSON.stringify(what)}`);

const fake = (machine: string): Link => {
  const id = ++made;
  const queue: (string | null)[] = [];
  let wake: (() => void) | null = null;
  const push = (frame: string | null) => {
    queue.push(frame);
    wake?.();
  };
  links.set(id, { machine, push });
  ask({ link: id, machine, method: "dial" });
  return {
    read: async () => {
      while (!queue.length) await new Promise<void>((done) => (wake = done));
      return queue.shift()!;
    },
    write: async (data: string) => ask({ link: id, machine, ...(JSON.parse(data) as object) }),
    close: () => {
      links.delete(id);
      push(null);
    },
  } as unknown as Link;
};

host.on<{ link: number; frames: unknown[] }>("frames", ({ link, frames }) => {
  for (const f of frames) links.get(link)?.push(JSON.stringify(f));
});
host.on<string>("cut", (machine) => {
  for (const [id, l] of [...links]) if (l.machine === machine) (links.delete(id), l.push(null));
});

const inner = Core.prototype as unknown as { run: (this: { dial: Dial }) => Promise<void> };
const run = inner.run;
inner.run = function (this: { dial: Dial }) {
  const dial = this.dial;
  this.dial = async () => {
    const { url } = (await dial()) as unknown as { url: string };
    return fake(decodeURIComponent(url.slice(url.lastIndexOf("/") + 1)));
  };
  return run.call(this);
};
