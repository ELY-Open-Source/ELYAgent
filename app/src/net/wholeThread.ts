import type { Frame } from "../protocol/Frame";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { type Core, Failed, type Link, VERSION } from "./core";
import { checked, contiguous } from "./shapes";

/** Begins waits that end with `stop`, whatever comes of what was waited for, and begins none after it; `done` lets go of the signal. */
export function stoppable(stop: AbortSignal) {
  let end!: (why: unknown) => void;
  const over = new Promise<never>((_, reject) => (end = reject));
  over.catch(() => {});
  const stopped = () => end(stop.reason);
  stop.addEventListener("abort", stopped);
  return {
    wait: async <T>(begin: () => Promise<T>): Promise<T> => {
      stop.throwIfAborted();
      return Promise.race([begin(), over]);
    },
    done: () => stop.removeEventListener("abort", stopped),
  };
}

/** Reads a session's main thread page by page, from its first event to the one that was its last when asked, on a connection of its own, as a read makes its thread the one Core pushes there; throws when that connection ends or stays silent or `stop` aborts, which the caller sees to when the Core is closed. */
export async function* wholeThread(core: Pick<Core, "dial" | "quiet">, session: string, stop: AbortSignal): AsyncGenerator<ThreadEvent[]> {
  stop.throwIfAborted();
  // For every wait, as closing a link need not end a read of it.
  const { wait, done } = stoppable(stop);
  const dialing = core.dial();
  try {
    const link = await wait(() => dialing);
    let id = 0;
    const read = async (at: { after: number | null }) => {
      await wait(() => link.write(JSON.stringify({ id: ++id, method: "thread.read", params: { session, thread: "main", ...at } })));
      return checked(await wait(() => answer(link, id, core.quiet)));
    };
    const last = (await read({ after: null })).at(-1)?.seq ?? 0;
    for (let after = 0; after < last; ) {
      const page = await read({ after });
      if (page[0]?.seq !== after + 1 || !contiguous(page)) throw new Error(`a page after ${after} did not continue the thread`);
      after = page[page.length - 1].seq;
      yield page.filter((e) => e.seq <= last);
    }
  } finally {
    done();
    dialing.then((link) => link.close()).catch((e) => console.warn(`core: closing the connection of a whole read failed: ${e}`));
  }
}

/** The result of request `id` on a link nothing else reads; other frames are passed over. */
async function answer(link: Link, id: number, quiet: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer for ${quiet} ms`)), quiet)));
  try {
    for (;;) {
      const data = await Promise.race([link.read(), silent]);
      if (data === null) throw new Error("connection closed");
      const frame = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)) as Frame;
      if (frame.type === "hello" && frame.version !== VERSION) throw new Error(`protocol version ${frame.version}, this app speaks ${VERSION}`);
      if (frame.type === "fail" && frame.id === id) throw new Failed(frame.error);
      if (frame.type === "reply" && frame.id === id) return (frame.reply as { result?: unknown }).result;
    }
  } finally {
    clearTimeout(timer);
  }
}
