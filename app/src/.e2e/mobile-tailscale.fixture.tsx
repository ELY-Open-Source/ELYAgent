import { mount, signal, Text, View } from "nsh";
import { nativeTailnet } from "../net/tailscale";

function Fixture() {
  const lines = signal<string[]>([]);
  const say = (line: string) => lines.update((prev) => [...prev, line]);

  void (async () => {
    const tailnet = nativeTailnet();
    try {
      say(`available:${tailnet.available()}`);
      if (!tailnet.available()) {
        say("error:tailnet unavailable");
        return;
      }
      const started = await tailnet.start("ely-phone-test");
      say(`start:port=${started.port} toklen=${started.token.length} state=${started.state}`);

      // Unauthenticated loopback access must be rejected with 401.
      const unauth = await fetch(`http://127.0.0.1:${started.port}/api/m/ely-probe`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      });
      say(`unauth:${unauth.status}`);

      // Interactive login against official control plane must return a live login.tailscale.com auth URL, including on repeat sign-in.
      const login = await tailnet.login();
      say(`login:online=${login.online} hasUrl=${login.authUrl.startsWith("https://")}`);
      const login2 = await tailnet.login();
      say(`login2:online=${login2.online} hasUrl=${login2.authUrl.startsWith("https://")}`);

      // Background resume must rebuild the loopback forwarder with a fresh token and shut down the old port.
      const resumed = await tailnet.resume();
      say(`resume:port=${resumed.port} tokChanged=${resumed.token !== started.token} toklen=${resumed.token.length}`);

      let oldClosed = false;
      try {
        await fetch(`http://127.0.0.1:${started.port}/api/m/ely-probe`, {
          headers: { Upgrade: "websocket", Connection: "Upgrade" },
        });
      } catch {
        oldClosed = true;
      }
      say(`oldClosed:${oldClosed}`);

      const newUnauth = await fetch(`http://127.0.0.1:${resumed.port}/api/m/ely-probe`, {
        headers: { Upgrade: "websocket", Connection: "Upgrade" },
      });
      say(`newUnauth:${newUnauth.status}`);

      await tailnet.stop();
      say("done:ok");
    } catch (e) {
      say(`error:${e}`);
    }
  })();

  return (
    <View testID="tailscale-e2e" class="flex-1 bg-background" style={{ padding: 24, paddingTop: 64, gap: 6 }}>
      {lines().map((l) => (
        <Text style={{ fontSize: 13 }}>{l}</Text>
      ))}
    </View>
  );
}

mount(() => <Fixture />);
