import { host, mount, signal, Text, View } from "nsh";
import type { MobileConnState } from "../net/mobile";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Machine } from "../protocol/Machine";
import type { Workflow } from "../protocol/Workflow";
import { renderMobileEmptyState } from "../tree/Notice";
import { AgentsPage } from "./AgentsPage";
import { PrefsStore } from "./prefs";
import { SettingsPane } from "./Settings";
import type { SettingsTab } from "./SettingsNav";
import { WorkflowsPage } from "./WorkflowsPage";

type Shown = { id: number; tab: SettingsTab; back: boolean; machines: Machine[]; agents: AgentInfo[]; workflows: Workflow[]; empty: { state: MobileConnState; online: number } | null };

/** A settings page, or the phone's empty list, filling the window with what host `show` gives; each `id` mounts it afresh. */
function Fixture() {
  const shown = signal<Shown[]>([]);
  host.on<Shown>("show", (next) => shown.set([next]));
  const prefs = new PrefsStore();
  const pressed = signal(0);
  return (
    <View testID="fixture" class="flex-1 bg-background">
      <Each of={shown()} key={(s) => s.id}>
        {(s) => {
          const list = async () => ({ agents: s().agents, catalog: null });
          const press = () => pressed.set(pressed() + 1);
          return s().empty ? (
            renderMobileEmptyState({ state: s().empty!.state, onlineCount: s().empty!.online, onOpenConnection: press, onRetry: press, onNewSession: press })
          ) : (
            <SettingsPane
              prefs={prefs}
              machines={() => s().machines}
              tab={() => s().tab}
              onBack={s().back ? () => {} : undefined}
              agents={(id) => <AgentsPage machineId={id} online={() => true} onList={list} onUpdate={list} onLogin={list} />}
              workflows={(id) => (
                <WorkflowsPage
                  machineId={id}
                  online={() => true}
                  onListWorkflows={async () => s().workflows}
                  onListAgents={list}
                  catalog={() => null}
                  onSave={async () => ({ agents: null, workflows: s().workflows }) as never}
                  onDelete={async () => ({ agents: null, workflows: s().workflows }) as never}
                />
              )}
            />
          );
        }}
      </Each>
      <Text testID="pressed" accessibilityLabel={`pressed:${pressed()}`}>{String(pressed())}</Text>
    </View>
  );
}

mount(() => <Fixture />);
