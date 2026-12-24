import { cleanup, computed, Scroll, signal, Text, untracked, View, type Signal } from "nsh";
import { t } from "nsh/i18n";
import { failureText } from "../panel/files";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Automation } from "../protocol/Automation";
import type { AutomationEntry } from "../protocol/AutomationEntry";
import type { Dirs } from "../protocol/Dirs";
import type { Session } from "../protocol/Session";
import { folderName, usedDirectories } from "../session/model";
import { configurable, IconKey, rowHover, SettingsGroup, tip, ToggleSwitch } from "../settings/controls";
import { stateKey, unread, type MachineSessions } from "../tree/model";
import { Countdown, Icon } from "../ui/kit";
import { tactile } from "../ui/motion";
import { content, radius, row, space, type } from "../ui/tokens";
import { Editor } from "./Editor";
import { ruleText, runsOf, runTime, type Form } from "./model";
import { Week } from "./Week";

export type AutomationsPageProps = {
  machines: () => readonly MachineSessions[];
  entries: (machine: string) => readonly AutomationEntry[];
  /** Why the machine's automation list could not be read. */
  failure: (machine: string) => string | null;
  /** Why the machine's scheduler is paused. */
  halted: (machine: string) => string | null;
  /** The machine the title's New key opened a new automation's editor for. */
  creating: Signal<string | null>;
  /** The machines with automations or something to say about them; with none the page is one line. */
  listed: () => readonly MachineSessions[];
  /** Opens a new automation's editor; null while no machine can take one. */
  onNew: () => (() => void) | null;
  agents: (machine: string) => readonly AgentInfo[];
  loadAgents: (machine: string) => void;
  agentsMissing: (machine: string) => boolean;
  fresh: (machine: string) => Pick<Form, "dir" | "agent" | "model" | "permission">;
  list: (machine: string, path: string | null) => Promise<Dirs>;
  save: (machine: string, a: Automation) => Promise<unknown>;
  run: (machine: string, id: string) => Promise<unknown>;
  remove: (machine: string, id: string) => Promise<unknown>;
  /** Opens a run's session in the main column. */
  openRun: (machine: string, session: string) => void;
  /** The desktop's per-automation notification mute, kept on this computer. */
  mutes?: { muted: (machine: string, automation: string) => boolean; mute: (machine: string, automation: string, on: boolean) => Promise<void> };
};

const MINUTE = 60_000;
const UNITS = ["days", "hours", "minutes", "seconds"] as const;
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
  const several = computed(() => props.machines().length > 1);
  /** Every machine's entries; the same ones again, as when only a session changed, draw nothing anew. */
  const planned = computed(() => props.listed().flatMap((m) => props.entries(m.machine.id).map((entry) => ({ machine: m.machine.id, entry }))), {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x.machine === b[i].machine && x.entry === b[i].entry),
  });
  const used = (machine: string) => () => usedDirectories(props.machines(), machine);
  const expand = (key: string | null, machine: string | null) => {
    open.set(key);
    if (key && machine && configurable) props.loadAgents(machine);
  };

  const Row = (p: { machine: string; name: () => string; entry: () => AutomationEntry }) => {
    const a = () => p.entry().automation;
    const key = `${p.machine}:${untracked(() => a().id)}`;
    const expanded = computed(() => open() === key);
    const live = computed(() => online(p.machine));
    /** The switch's save is in flight: the row neither opens nor switches again until it ends. */
    const flipping = signal(false);
    const hovered = signal(false);
    const focused = signal(false);
    const muted = () => props.mutes?.muted(p.machine, a().id) ?? false;
    const toggleMute = () => {
      clear();
      props.mutes?.mute(p.machine, a().id, !muted()).catch((e: unknown) => {
        console.error(`automations: muting ${key} failed: ${e}`);
        failed.set(new Map(failed()).set(key, t("automations.mute.failed", { reason: failureText(e) })));
      });
    };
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
      <View testID={`automation:${a().id}`} onFocusIn={() => focused.set(true)} onFocusOut={() => focused.set(false)}>
        <View
          testID={`automation-row:${a().id}`}
          role="button"
          accessibilityLabel={a().name}
          accessibilityState={{ expanded: expanded(), busy: flipping() }}
          disabled={busy() !== null}
          onMouseEnter={() => hovered.set(true)}
          onMouseLeave={() => hovered.set(false)}
          onPress={() => flipping() || expand(expanded() ? null : key, p.machine)}
          hoverStyle={{ backgroundColor: rowHover() }}
          style={{ minHeight: row.control, flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(3), paddingVertical: space(1), ...tactile("background-color") }}
        >
          {a().creator.kind === "session" ? (
            <View testID={`automation-agent-mark:${a().id}`} accessibilityLabel={t("automations.by_agent")} tooltip={tip(t("automations.by_agent"))}>
              <Icon glyph="chat" size="small" variant="muted" label={null} />
            </View>
          ) : null}
          {p.entry().error ? (
            <View testID={`automation-error-mark:${a().id}`} accessibilityLabel={t("automations.error", { reason: p.entry().error! })} tooltip={tip(t("automations.error", { reason: p.entry().error! }))}>
              <Icon glyph="alert" size="small" variant="accent" label={null} />
            </View>
          ) : null}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text class="text-foreground" style={{ ...body, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
              {a().name}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space(1) }}>
              <Text class="text-muted-foreground" style={{ ...small, flexShrink: 1 }}>
                {ruleText(a().rule)}
              </Text>
              <Text class="text-muted-foreground" style={{ ...small, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>
                {`· ${folderName(a().dir)}`}
              </Text>
              {several() ? (
                <Text testID={`automation-machine:${a().id}`} class="text-muted-foreground" style={{ ...small, flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>
                  {`· ${p.name()}`}
                </Text>
              ) : null}
            </View>
          </View>
          {p.entry().next === null ? (
            <Text testID={`automation-next:${a().id}`} class="text-muted-foreground" style={{ ...small, numberOfLines: 1 }}>
              {t("automations.next.none")}
            </Text>
          ) : (
            <View testID={`automation-next:${a().id}`}>
              <Countdown label={t("automations.countdown")} target={p.entry().next!} units={UNITS.map((u) => t(`automations.countdown.${u}`))} done={t("automations.next.due")} variant="inline" size="small" />
            </View>
          )}
          {props.mutes ? (
            <View testID={`automation-mute-key:${a().id}`} focusWithinStyle={{ opacity: 1 }} style={{ opacity: muted() || hovered() || focused() ? 1 : 0, ...tactile("opacity") }}>
              <IconKey
                testID={`automation-mute:${a().id}`}
                glyph={muted() ? "volumeOff" : "volume"}
                label={t(muted() ? "automations.unmute" : "automations.mute", { name: a().name })}
                onPress={toggleMute}
              />
            </View>
          ) : null}
          {configurable ? <ToggleSwitch testID={`automation-toggle:${a().id}`} checked={() => a().enabled} disabled={() => !live() || expanded()} busy={flipping} accessibilityLabel={t("automations.enabled", { name: a().name })} onChange={flip} /> : null}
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
            main={() => target() === null}
            fresh={props.fresh(p.machine)}
            agents={() => props.agents(p.machine)}
            agentsMissing={() => props.agentsMissing(p.machine)}
            loadAgents={() => props.loadAgents(p.machine)}
            used={used(p.machine)}
            online={live}
            list={(path) => props.list(p.machine, path)}
            onSave={(next) => props.save(p.machine, next).then(clear)}
            onRun={() => props.run(p.machine, a().id)}
            onDelete={() => props.remove(p.machine, a().id)}
            onClose={() => expand(null, null)}
            onBusy={(on) => busy.set(on ? key : null)}
          />
        ) : null}
        {expanded() ? <Runs machine={p.machine} id={a().id} /> : null}
      </View>
    );
  };

  /** An open automation's runs, latest first (PRD 自动化页): time, title and state, unread ones dotted. */
  const Runs = (p: { machine: string; id: string }) => {
    const list = () => runsOf(props.machines().find((m) => m.machine.id === p.machine)?.sessions ?? [], p.id);
    const has = computed(() => list().length > 0);
    return (
      <View testID="automation-runs" style={{ gap: space(1), paddingHorizontal: space(3), paddingBottom: space(3) }}>
        <Text class="text-muted-foreground" style={{ ...small, fontWeight: type.smallStrong.weight }}>
          {t("automations.runs")}
        </Text>
        {has() ? (
          <Each of={list()} key={(s) => s.id}>
            {(s) => <RunRow machine={p.machine} session={s} />}
          </Each>
        ) : (
          <Text testID="automation-runs-empty" class="text-muted-foreground" style={small}>
            {t("automations.runs.empty")}
          </Text>
        )}
      </View>
    );
  };

  const RunRow = (p: { machine: string; session: () => Session }) => {
    const id = () => p.session().id;
    const fresh = () => unread(p.session());
    const when = () => runTime(p.session().created, now());
    const state = () => t(stateKey(p.session()));
    const live = computed(() => online(p.machine));
    return (
      <View
        testID={`automation-run:${id()}`}
        role="button"
        accessibilityLabel={[when(), p.session().title, state(), ...(fresh() ? [t("tree.unread")] : []), ...(live() ? [] : [t("conn.offline")])].join(", ")}
        disabled={busy() !== null || !live()}
        onPress={() => props.openRun(p.machine, id())}
        hoverStyle={{ backgroundColor: rowHover() }}
        style={{ minHeight: row.control, flexDirection: "row", alignItems: "center", gap: space(2), marginHorizontal: -space(2), paddingHorizontal: space(2), borderRadius: radius.control, ...tactile("background-color") }}
      >
        <View style={{ width: 6, alignItems: "center" }}>{fresh() ? <View testID={`automation-run-unread:${id()}`} class="bg-accent" style={{ width: 6, height: 6, borderRadius: 3 }} /> : null}</View>
        <Text class="text-muted-foreground" style={{ ...small, numberOfLines: 1, flexShrink: 0 }}>
          {when()}
        </Text>
        <Text class={live() ? "text-foreground" : "text-muted-foreground"} style={{ ...body, numberOfLines: 1, flex: 1, minWidth: 0 }}>
          {p.session().title}
        </Text>
        <Text class="text-muted-foreground" style={{ ...small, numberOfLines: 1, flexShrink: 0 }}>
          {state()}
        </Text>
      </View>
    );
  };

  const target = props.creating;
  const Group = (p: { id: string; name: () => string }) => {
    const has = computed(() => props.entries(p.id).length > 0);
    const named = (text: string) => (several() ? `${p.name()} · ${text}` : text);
    return (
      <View style={{ gap: space(1) }}>
        {props.failure(p.id) !== null ? (
          <Text testID={`automations-failed:${p.id}`} role="alert" class="text-destructive" style={small}>
            {named(t("automations.list.failed", { reason: props.failure(p.id)! }))}
          </Text>
        ) : null}
        {props.halted(p.id) !== null ? (
          <Text testID={`automations-halted:${p.id}`} role="alert" class="text-destructive" style={small}>
            {named(t("automations.halted", { reason: props.halted(p.id)! }))}
          </Text>
        ) : null}
        {has() ? (
          <SettingsGroup>
            <Each of={props.entries(p.id)} key={(e) => e.automation.id}>
              {(entry) => <Row machine={p.id} name={p.name} entry={entry} />}
            </Each>
          </SettingsGroup>
        ) : null}
      </View>
    );
  };
  return (
    <Scroll testID="automations-page" keyboardShouldPersistTaps="handled" style={{ flex: 1, minHeight: 0 }}>
      <View style={{ width: "100%", maxWidth: content, alignSelf: "center", paddingHorizontal: space(4), paddingVertical: space(4), gap: space(4) }}>
        <Week entries={planned} now={now} onSelect={(machine, id) => expand(`${machine}:${id}`, machine)} />
        {target() ? (
          <SettingsGroup testID="automation-new">
            <Editor
              testID="automation-editor"
              machine={target()!}
              automation={null}
              main={() => true}
              fresh={props.fresh(target()!)}
              agents={() => props.agents(target()!)}
              agentsMissing={() => props.agentsMissing(target()!)}
              loadAgents={() => props.loadAgents(target()!)}
              used={used(target()!)}
              online={() => online(target()!)}
              list={(path) => props.list(target()!, path)}
              onSave={(next) => props.save(target()!, next)}
              onClose={() => props.creating.set(null)}
            />
          </SettingsGroup>
        ) : null}
        {props.listed().length === 0 && target() === null ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(2) }}>
            <Text testID="automations-empty" class="text-muted-foreground" style={body}>
              {t("automations.empty")}
            </Text>
            {props.onNew() ? <IconKey testID="automations-new" glyph="plus" label={t("automations.new")} onPress={() => props.onNew()?.()} /> : null}
          </View>
        ) : null}
        <Each of={props.listed()} key={(m) => m.machine.id}>
          {(m) => <Group id={m().machine.id} name={() => m().machine.name} />}
        </Each>
      </View>
    </Scroll>
  );
}
