import { expect, test } from "nsh/test";
import { FakeCore, until } from "./core.fake";
import { connectMachines } from "./machines";

test("T133 T29①: a peer that comes back reads the machine directory again instead of waiting for the poll, and the machine list is built once per change (T208)", async () => {
  const here = new FakeCore();
  const peer = new FakeCore();
  let lists = 0;
  let peerOnline = true;
  const net = {
    local: here.dial,
    dial: () => peer.dial,
    list: async () => {
      lists += 1;
      return [{ id: "local", name: "here", online: true }, { id: "p", name: "peer", online: peerOnline }];
    },
  };
  const machines = connectMachines(() => {}, net);
  const peerShown = () => machines.machines().find((m) => m.machine.id === "p")?.machine.online;
  await until(() => peerShown() === true);
  peerOnline = false;
  peer.cut(60_000);
  machines.refresh();
  await until(() => peerShown() === false);
  const before = lists;
  peerOnline = true;
  peer.now = peer.downUntil;
  await until(() => peerShown() === true);
  expect(lists).toBe(before + 1);
  expect(machines.machines()).toBe(machines.machines());
});
