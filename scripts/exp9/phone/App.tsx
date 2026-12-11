import { effect, lifecycle, mount, signal, Text, View } from "nsh";
import { Tailnet } from "exp9-tailnet";

const lines = signal<string[]>([]);

function say(line: string) {
  console.log(`@@exp9 ${line}`);
  lines.update((ls) => [...ls, line]);
}

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function probeAll(tag: string) {
  const want = need("EXP9_MACHINES").split(",");
  let hosts = new Map<string, string>();
  for (let i = 0; i < 30 && want.some((h) => !hosts.has(h)); i++) {
    hosts = new Map((await Tailnet.machines()).map((m) => m.split(" ") as [string, string]));
    if (want.some((h) => !hosts.has(h))) await new Promise((r) => setTimeout(r, 1000));
  }
  say(`${tag}:machines ${[...hosts.keys()].join(",")}`);
  for (const host of want) {
    const ip = hosts.get(host);
    try {
      if (!ip) throw new Error("not online");
      say(`${tag}:ok ${host} ${await Tailnet.probe(ip)}`);
    } catch (e) {
      say(`${tag}:fail ${host} ${e}`);
    }
  }
  say(`${tag}:done`);
}

function App() {
  let away = false;
  let round = 0;
  Promise.resolve()
    .then(() => Tailnet.up(`exp9-${process.platform}`, need("EXP9_CONTROL_URL"), need("EXP9_AUTHKEY")))
    .then((self) => say(`up ${self}`))
    .then(() => say(`want ${need("EXP9_MACHINES")}`))
    .then(() => probeAll("start"))
    .catch((e) => say(`error ${e}`));
  effect(() => {
    const state = lifecycle();
    if (state === "background") {
      away = true;
      say("background");
    } else if (state === "active" && away) {
      away = false;
      round += 1;
      void probeAll(`resume${round}`).catch((e) => say(`error ${e}`));
    }
  });
  return (
    <View style={{ flex: 1, padding: 24, paddingTop: 64, gap: 8 }}>
      <Each of={lines()}>{(l) => <Text style={{ fontSize: 14 }}>{l()}</Text>}</Each>
    </View>
  );
}

mount(App);
