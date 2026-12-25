import { host, mount, signal, Text } from "nsh";
import type { Machine } from "../protocol/Machine";
import type { Link } from "./core";
import { connectMachines } from "./machines";

const PEER: Machine = { id: "m_p", name: "p", online: true };

/** A Core with no sessions. */
const empty = async (): Promise<Link> => {
  const frames = [{ type: "hello", version: 4 } as object];
  let wake = () => {};
  return {
    write: async (data) => {
      const { id, method } = JSON.parse(data) as { id: number; method: string };
      frames.push({ type: "reply", id, reply: { method, result: method === "sessions.list" ? { sessions: [], more: false } : [] } });
      wake();
    },
    read: async () => {
      if (!frames.length) await new Promise<void>((done) => (wake = done));
      return JSON.stringify(frames.shift());
    },
    close: () => {},
  };
};

/** The machines' manager, which host `leave` unmounts; its directory reads wait for host `answer`. */
function Fixture() {
  const [on, asked, dials] = [signal(true), signal(0), signal(0)];
  let [reads, dialled] = [0, 0];
  const waiting: ((list: Machine[]) => void)[] = [];
  const Manager = () => {
    connectMachines(() => {}, {
      local: empty,
      dial: () => () => (dials.set(++dialled), empty()),
      list: () => (asked.set(++reads), new Promise((done) => waiting.push(done))),
    });
    return <Text>managed</Text>;
  };
  host.on("leave", () => on.set(false));
  host.on("answer", () => waiting.splice(0).forEach((done) => done([{ id: "local", name: "here", online: true }, PEER])));
  return (
    <>
      {on() ? <Manager /> : null}
      <Text testID="asked" accessibilityLabel={String(asked())}>asked</Text>
      <Text testID="dials" accessibilityLabel={String(dials())}>dials</Text>
    </>
  );
}

mount(() => <Fixture />);
