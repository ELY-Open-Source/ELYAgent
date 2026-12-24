import { host, mount, signal, Text, View } from "nsh";
import type { Worker } from "../protocol/Worker";
import { ChangesPanel } from "./ChangesPanel";
import { DockPanel } from "./DockPanel";
import { FollowupStore } from "./followup";
import { FollowupPanel } from "./FollowupPanel";
import type { PanelMode } from "./model";
import { panelTabs } from "./Tabs";
import { WorkersPanel } from "./WorkersPanel";

type Shown = { width: number; workers: Worker[]; git: number };

/** The dock alone, `width` wide in the window's height, over the app's panels; the Files tab is a bare view that fills it. Host `show` sets what it holds, `mode` the open tab, `pill` reads where the tabs' underline rests. */
function Fixture() {
  const shown = signal<Shown>({ width: 360, workers: [], git: 0 });
  const mode = signal<PanelMode>("changes");
  const pill = signal("");
  host.on<Shown>("show", (next) => shown.set(next));
  host.on<PanelMode>("mode", (next) => mode.set(next));
  const store = new FollowupStore();
  const hasWorkers = () => shown().workers.length > 0;
  const probe = panelTabs({ mode, onMode: () => {}, hasWorkers });
  host.on<number>("pill", (n) => void probe.pill.getValue().then((v) => pill.set(`pill:${n}:${v}`)));
  return (
    <View class="flex-1 flex-row bg-background">
      <View class="flex-1">
        <Text>{pill()}</Text>
      </View>
      <DockPanel
        mode={mode}
        onMode={(m) => mode.set(m)}
        hasWorkers={hasWorkers}
        width={() => shown().width}
        max={() => shown().width}
        onWidth={() => {}}
        onClose={() => {}}
        body={(m) =>
          m === "changes" ? (
            <ChangesPanel
              target={() => ({ machine: "m", session: "s" })}
              turn={() => 1}
              running={() => false}
              online={() => true}
              onDiff={async () => ({ text: "" })}
              more={() => false}
              onOlder={() => {}}
              git={<View testID="git" style={{ height: shown().git }} />}
            />
          ) : m === "workers" ? (
            <WorkersPanel agents={() => []} workers={() => shown().workers} open={() => null} online={() => true} onOpen={() => {}} onBack={() => {}} flow={() => null} />
          ) : m === "followup" ? (
            <FollowupPanel
              target={() => ({ machine: "m", session: "s" })}
              store={store}
              online={() => true}
              forkable={() => null}
              onAsk={async () => ({ text: "", tokens: null })}
              agents={() => []}
              agent={() => "claude"}
              model={() => null}
              level={() => null}
              levels={() => []}
              sendKey={() => null}
            />
          ) : (
            <View testID="filler" class="flex-1" />
          )
        }
      />
    </View>
  );
}

mount(() => <Fixture />);
