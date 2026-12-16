import { host, mount, signal, Text, View, type OpenUrlResult } from "nsh";
import { createUpdateCheck } from "../net/update";
import type { Release } from "../protocol/Release";
import { UpdateCard } from "./UpdateCard";

type Pending<T> = { resolve: (v: T) => void; reject: (e: Error) => void };

function Fixture() {
  const online = signal(false);
  const calls = signal(0);
  const opens = signal(0);
  let checks: Pending<Release>[] = [];
  let opening: Pending<OpenUrlResult>[] = [];
  const update = createUpdateCheck(
    online,
    () => {
      calls.set(calls() + 1);
      return new Promise<Release>((resolve, reject) => checks.push({ resolve, reject }));
    },
    () => {
      opens.set(opens() + 1);
      return new Promise<OpenUrlResult>((resolve, reject) => opening.push({ resolve, reject }));
    },
  );
  const take = <T,>(list: Pending<T>[], i: number) => list[i] ?? null;
  host.on<boolean>("online", (on) => online.set(Boolean(on)));
  host.on<string>("latest", (v) => {
    take(checks, checks.length - 1)?.resolve({ current: "0.1.0", latest: v, url: `https://github.com/ELY-Open-Source/ELYAgent/releases/tag/v${v}`, newer: v !== "0.1.0" });
  });
  host.on<string>("fail", (m) => take(checks, checks.length - 1)?.reject(new Error(m)));
  host.on<string>("opened", (how) => {
    const [which, result] = how.split(":");
    const p = take(opening, which === "first" ? 0 : opening.length - 1);
    if (result === "ok") p?.resolve({ opened: true });
    else if (result === "refuse") p?.resolve({ opened: false });
    else p?.reject(new TypeError("refused"));
  });
  host.on("reset", () => {
    checks = [];
    opening = [];
  });
  return (
    <View style={{ flex: 1 }}>
      <Text testID="probe">{`calls:${calls()} opens:${opens()}`}</Text>
      <UpdateCard update={update} />
    </View>
  );
}

mount(() => <Fixture />);
