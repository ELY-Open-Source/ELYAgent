import { cleanup, computed, Scroll, signal, Text, untracked, View, type Signal } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Automation } from "../protocol/Automation";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Dirs } from "../protocol/Dirs";
import { folderName, usedDirectories } from "../session/model";
import { hairline, rowHover, SettingsGroup, ToggleSwitch } from "../settings/controls";
import type { MachineSessions } from "../tree/model";
import { Icon } from "../ui/kit";
import { tactile } from "../ui/motion";
import { content, row, space, type } from "../ui/tokens";
import { Editor } from "./Editor";
import { nextText, ruleText, type Form } from "./model";

export type AutomationsPageProps = {
  machines: () => readonly MachineSessions[];
  entries: (machine: string) => readonly AutomationEntry[];
  /** Why the machine's automation list could not be read. */
  failure: (machine: string) => string | null;
  /** The machine the title's New key opened a new automation's editor for. */
  creating: Signal<string | null>;
  agents: (machine: string) => readonly AgentInfo[];
  loadAgents: (machine: string) => void;
  agentsFailed: (machine: string) => boolean;
  fresh: (machine: string) => Pick<Form, "dir" | "agent" | "model" | "permission">;
  list: (machine: string, path: string | null) => Promise<Dirs>;
  save: (machine: string, a: Automation) => Promise<unknown>;
  run: (machine: string, id: string) => Promise<unknown>;
  remove: (machine: string, id: string) => Promise<unknown>;
};

const MINUTE = 60_000;
const small = { fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight } as const;
const body = { fontSize: type.body.size, lineHeight: type.body.line } as const;

/** The automations page (PRD 自动化页): each machine's automations, one row each, opening in place into its editor. */
export function AutomationsPage(props: AutomationsPageProps) {
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), MINUTE);
  cleanup(() => clearInterval(tick));
  const open = signal<string | null>(null);
  const failed = signal<ReadonlyMap<string, string>>(new Map());
  /** The row whose editor has a save, run or delete in flight: rows stay as they are until it ends, so its outcome lands in it. */
  const busy = signal<string | null>(null);

  const online = (machine: string) => props.machines().some((m) => m.machine.id === machine && m.machine.online);
  const shown = () => props.machines().filter((m) => m.machine.online || props.entries(m.machine.id).length > 0);
  const several = () => shown().length > 1;
  const none = () => props.creating() === null && shown().every((m) => props.entries(m.machine.id).length === 0 && props.failure(m.machine.id) === null);
  const used = (machine: string) => () => usedDirectories(props.machines(), machine);
  const expand = (key: string | null, machine: string | null) => {
    open.set(key);
    if (machine) props.loadAgents(machine);
  };

  const Row = (p: { machine: string; entry: () => AutomationEntry }) => {
    const a = () => p.entry().automation;
    const key = `${p.machine}:${untracked(() => a().id)}`;
    const expanded = computed(() => open() === key);
    /** The switch's save is in flight: the row neither opens nor switches again until it ends. */
    const flipping = signal(false);
    const clear = () => {
      const next = new Map(failed());
      next.delete(key);
      failed.set(next);
    };
    const flip = () => {
      clear();
      flipping.set(true);
      props
        .save(p.machine, { ...a(), enabled: !a().enabled })
        .catch((e: unknown) => {
          console.error(`automations: switching ${key} failed: ${e}`);
          failed.set(new Map(failed()).set(key, t("automations.save.failed", { reason: failureText(e) })));
        })
        .finally(() => flipping.set(false));
    };
    return (
      <View testID={`automation:${a().id}`} style={{ borderTopWidth: 1, borderTopColor: hairline() }}>
        <View
          testID={`automation-row:${a().id}`}
          role="button"
          accessibilityLabel={a().name}
          accessibilityState={{ expanded: expanded() }}
          disabled={busy() !== null || flipping()}
          onPress={() => expand(expanded() ? null : key, p.machine)}
          hoverStyle={{ backgroundColor: rowHover() }}
          style={{ minHeight: row.control, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(3), paddingVertical: space(1), ...tactile("background-color") }}
        >
          {a().creator.kind === "session" ? (
            <View testID={`automation-agent-mark:${a().id}`} accessibilityLabel={t("automations.by_agent")} tooltip={t("automations.by_agent")}>
              <Icon glyph="chat" size="small" variant="muted" label={null} />
            </View>
          ) : null}
          {p.entry().error ? (
            <View testID={`automation-error-mark:${a().id}`} accessibilityLabel={t("automations.error", { reason: p.entry().error! })} tooltip={t("automations.error", { reason: p.entry().error! })}>
              <Icon glyph="alert" size="small" variant="accent" label={null} />
            </View>
          ) : null}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
              {a().name}
            </Text>
            <Text class="text-muted-foreground" style={{ ...small, numberOfLines: 1 }}>
              {`${ruleText(a().rule)} · ${folderName(a().dir)}`}
            </Text>
          </View>
          <Text testID={`automation-next:${a().id}`} class="text-muted-foreground" style={{ ...small, numberOfLines: 1 }}>
            {nextText(p.entry().next, now())}
          </Text>
          <ToggleSwitch testID={`automation-toggle:${a().id}`} checked={() => a().enabled} disabled={() => !online(p.machine) || flipping() || expanded()} accessibilityLabel={t("automations.enabled", { name: a().name })} onChange={flip} />
        </View>
        {failed().get(key) ? (
          <Text testID={`automation-switch-error:${a().id}`} role="alert" class="text-destructive" style={{ ...small, paddingHorizontal: space(3) }}>
            {failed().get(key)!}
          </Text>
        ) : null}
        {expanded() ? (
          <Editor
            testID="automation-editor"
            machine={p.machine}
            automation={a()}
            fresh={props.fresh(p.machine)}
            agents={() => props.agents(p.machine)}
            agentsFailed={() => props.agentsFailed(p.machine)}
            loadAgents={() => props.loadAgents(p.machine)}
            used={used(p.machine)}
            online={() => online(p.machine)}
            list={(path) => props.list(p.machine, path)}
            onSave={(next) => props.save(p.machine, next).then(clear)}
            onRun={() => props.run(p.machine, a().id)}
            onDelete={() => props.remove(p.machine, a().id)}
            onClose={() => expand(null, null)}
            onBusy={(on) => busy.set(on ? key : null)}
          />
        ) : null}
      </View>
    );
  };

  const target = props.creating;
  const Group = (p: { id: string; name: () => string }) => {
    const has = computed(() => props.entries(p.id).length > 0);
    return (
      <View style={{ gap: space(1) }}>
        {several() ? (
          <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight }}>
            {p.name()}
          </Text>
        ) : null}
        {props.failure(p.id) !== null ? (
          <Text testID={`automations-failed:${p.id}`} role="alert" class="text-destructive" style={small}>
            {t("automations.list.failed", { reason: props.failure(p.id)! })}
          </Text>
        ) : null}
        {has() ? (
          <SettingsGroup>
            <Each of={props.entries(p.id)} key={(e) => e.automation.id}>
              {(entry) => <Row machine={p.id} entry={entry} />}
            </Each>
          </SettingsGroup>
        ) : null}
      </View>
    );
  };
  return (
    <Scroll testID="automations-page" keyboardShouldPersistTaps="handled" style={{ flex: 1, minHeight: 0 }}>
      <View style={{ width: "100%", maxWidth: content, alignSelf: "center", paddingHorizontal: space(4), paddingVertical: space(4), gap: space(4) }}>
        {target() ? (
          <SettingsGroup testID="automation-new">
            <Editor
              testID="automation-editor"
              machine={target()!}
              automation={null}
              fresh={props.fresh(target()!)}
              agents={() => props.agents(target()!)}
              agentsFailed={() => props.agentsFailed(target()!)}
              loadAgents={() => props.loadAgents(target()!)}
              used={used(target()!)}
              online={() => online(target()!)}
              list={(path) => props.list(target()!, path)}
              onSave={(next) => props.save(target()!, next)}
              onClose={() => props.creating.set(null)}
            />
          </SettingsGroup>
        ) : null}
        {none() ? (
          <Text testID="automations-empty" class="text-muted-foreground" style={body}>
            {t("automations.empty")}
          </Text>
        ) : null}
        <Each of={shown()} key={(m) => m.machine.id}>
          {(m) => <Group id={m().machine.id} name={() => m().machine.name} />}
        </Each>
      </View>
    </Scroll>
  );
}
