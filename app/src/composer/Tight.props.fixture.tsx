import { host, mount, signal, View, windowSize } from "nsh";
import { isCompactHeight } from "../ui/tokens";
import { Approval, type Ask } from "./Approval";
import { Composer } from "./Composer";
import { createComposerState } from "./state";

type Shown = { keyboard: number; asks: Ask[]; failure: string | null; queue: number; note?: string };
const HEADER = 56;

/** A phone thread's column over a keyboard: a header and the composer with an approval standing in for its card; host `show` sets what it holds. */
function Fixture() {
  const shown = signal<Shown>({ keyboard: 0, asks: [], failure: null, queue: 0 });
  host.on<Shown>("show", (next) => shown.set(next));
  const state = createComposerState();
  const room = () => windowSize().height - shown().keyboard;
  return (
    <View testID="screen" style={{ flex: 1, paddingBottom: shown().keyboard, justifyContent: "space-between" }}>
      <View testID="header" style={{ height: HEADER }} />
      <Composer
        sessionKey={() => "m:s"}
        state={state}
        error={() => shown().note ?? null}
        compact={() => shown().keyboard > 0 && isCompactHeight(room())}
        height={() => room() - HEADER}
        locked={() => true}
        status={() => "running"}
        goal={() => false}
        swarm={() => false}
        agent={() => "claude"}
        model={() => null}
        workflow={() => null}
        agents={() => []}
        workflows={() => []}
        online={() => true}
        onSend={() => Promise.resolve()}
        onStop={() => Promise.resolve()}
        onGoal={() => {}}
        queue={() => Array.from({ length: shown().queue }, (_, i) => ({ id: `q${i}`, text: `queued ${i}` }))}
        onQueue={() => Promise.resolve()}
        asking={() => shown().asks.length > 0}
        approval={(height, compact, badges, _stop, beside) => (
          <Approval asks={() => shown().asks} room={height} compact={compact} badges={badges} alone={beside.alone} writing={beside.writing} online={() => true} running={() => true} answered={() => ({ pending: false, failure: shown().failure })} onChoose={() => Promise.resolve()} onStop={() => Promise.resolve()} />
        )}
      />
    </View>
  );
}

mount(() => <Fixture />);
