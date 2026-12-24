import { cleanup, computed, createAnimatedValue, effect, platform, Scroll, signal, Text, token, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Failed } from "../net/core";
import type { SkillEntry } from "../protocol/SkillEntry";
import type { SkillSwitch } from "../protocol/SkillSwitch";
import { duration, NUDGE, rise, tactile } from "../ui/motion";
import { radius, row, space, type } from "../ui/tokens";
import { rowFocus, rowHover, SegmentedPill, SettingsGroup, StatusLabel, tip, ToggleSwitch } from "./controls";

const body = { fontSize: type.body.size, lineHeight: type.body.line } as const;
const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;
/** What a row shows under its name, in line with it. */
const below = { paddingHorizontal: space(4), paddingBottom: space(2) } as const;
const ROW_H = platform.desktop ? row.control : space(11);
const TIP_W = 360;

export type SkillsPageProps = {
  machineId: () => string | null;
  /** The machine's enabled agents, one tab each, or null until its agents are listed; the page lists the chosen one's skills folders. */
  agents: () => { id: string; name: string }[] | null;
  /** The machine's last `agents.list` failed; while the agents are unknown the page says so, else that they load. */
  agentsFailed: (machineId: string | null) => boolean;
  online: (machineId: string | null) => boolean;
  onList: (machineId: string, agent: string) => Promise<SkillEntry[]>;
  onSwitch: (machineId: string, change: SkillSwitch) => Promise<void>;
  /** A switch on the machine is in flight, from this page or not. */
  switching: (machineId: string) => boolean;
  /** Why the last switch of the agent's `name` on the machine failed; its next switch clears it. */
  failure: (machineId: string, agent: string, name: string) => string | null;
};

/** One source of skills: the user's own (`folder` null) or a session folder's. */
export type SkillGroup = { folder: string | null; skills: SkillEntry[] };

/** The skills by source: the user's first, then each folder in path order; each keeps Core's order. */
export function skillGroups(skills: SkillEntry[]): SkillGroup[] {
  const by = new Map<string | null, SkillEntry[]>();
  for (const s of skills) by.set(s.folder ?? null, [...(by.get(s.folder ?? null) ?? []), s]);
  return [...by.keys()].sort((a, b) => (a === null ? -1 : b === null ? 1 : a < b ? -1 : a > b ? 1 : 0)).map((folder) => ({ folder, skills: by.get(folder)! }));
}

const detail = (e: unknown) => (e instanceof Failed ? e.failure.message : String(e));

/** Settings -> Skills page: the selected machine's skills by source, each a name and a switch; pressing the name shows its description. A row shows only what Core listed: the list is read on show, on reconnect and once the switches on the machine settle, never while one is in flight. */
export function SkillsPage(props: SkillsPageProps) {
  const skills = signal<SkillEntry[]>([]);
  const loading = signal(false);
  const loaded = signal(false);
  /** The list was read after the latest connect and the latest settled switch; only then do switches go out. */
  const fresh = signal(false);
  const listError = signal<string | null>(null);
  let listSeq = 0;
  let active: string | null = null;
  const picked = signal<string | null>(null);
  /** The chosen tab, or the first agent while the chosen one is not enabled. */
  const agent = computed(() => {
    const all = props.agents() ?? [];
    return all.find((a) => a.id === picked())?.id ?? all[0]?.id ?? null;
  });

  /** What the list is read for; it changes only on a machine or agent switch, a connect or disconnect, the first switch starting or the last one settling. */
  const want = computed(() => {
    const id = props.machineId();
    const chosen = agent();
    return { id, agent: chosen, ready: props.online(id) && id !== null && chosen !== null && !props.switching(id) };
  }, { equals: (a, b) => a.id === b.id && a.agent === b.agent && a.ready === b.ready });

  effect(() => {
    const { id, agent, ready } = want();
    const seq = ++listSeq;
    untracked(() => {
      if (`${id}\n${agent}` !== active) {
        active = `${id}\n${agent}`;
        skills.set([]);
        loaded.set(false);
      }
      fresh.set(false);
      listError.set(null);
      loading.set(ready);
    });
    if (!ready || id === null || agent === null) return;
    untracked(() => props.onList(id, agent)).then(
      (list) => {
        if (seq !== listSeq) return;
        skills.set(list);
        loaded.set(true);
        fresh.set(true);
        loading.set(false);
      },
      (e) => {
        if (seq !== listSeq) return;
        console.error(`skills: skills.list of ${agent} failed for ${id}: ${e}`);
        listError.set(detail(e));
        loading.set(false);
      },
    );
  });
  cleanup(() => ++listSeq);

  /** Switches a name; the row changes when the list read after the switch lands. */
  const flip = (change: SkillSwitch) => {
    const id = props.machineId();
    if (!id || !fresh()) return;
    props.onSwitch(id, change).catch((e) => console.error(`skills: skills.update ${change.name} to ${change.enabled} failed for ${id}: ${e}`));
  };

  const isOnline = computed(() => props.online(props.machineId()));
  const groups = computed(() => skillGroups(skills()));
  /** The machine is there but its agents are unknown: still read, or that failed. */
  const unknown = computed(() => (!isOnline() || props.agents() !== null ? null : props.agentsFailed(props.machineId()) ? "failed" : "loading"));
  const empty = computed(() => loaded() && skills().length === 0);

  return (
    <View testID="settings-skills" style={{ gap: space(4) }}>
      {(props.agents()?.length ?? 0) > 0 ? (
        <Scroll testID="skills-agents" horizontal scrollbar={false} contentStyle={{ flexDirection: "row" }}>
          <SegmentedPill
            indicatorTestID="skills-agent-pill"
            items={props.agents()!.map((a) => ({ id: a.id, label: () => a.name, testID: `skills-agent:${a.id}` }))}
            value={() => agent() ?? ""}
            onChange={(id) => picked.set(id)}
          />
        </Scroll>
      ) : isOnline() && props.agents() !== null ? (
        <Text testID="skills-no-agents" class="text-muted-foreground" style={body}>
          {t("skills.noAgents")}
        </Text>
      ) : null}
      {!isOnline() ? (
        <Text testID="skills-offline" class="text-muted-foreground" style={body}>
          {t("skills.offline")}
        </Text>
      ) : unknown() === "loading" || (loading() && !loaded()) ? (
        <StatusLabel testID="skills-loading" label={t("skills.loading")} variant="busy" />
      ) : null}
      {unknown() === "failed" ? <Failure testID="skills-agents-error" /> : null}
      {listError() !== null ? <Failure testID="skills-error" detail={listError()!} /> : null}
      {empty() ? (
        <Text testID="skills-empty" class="text-muted-foreground" style={body}>
          {t("skills.empty")}
        </Text>
      ) : null}
      <Each of={groups()} key={(g) => g.folder ?? ""}>
        {(group) => (
          <View testID={`skills-group:${untracked(group).folder ?? "user"}`} style={{ gap: space(2) }}>
            {untracked(group).folder !== null ? (
              <Text class="text-muted-foreground" style={{ ...small, numberOfLines: 1, fontFamily: token("font-mono") }}>
                {untracked(group).folder}
              </Text>
            ) : null}
            <SettingsGroup>
              <Each of={group().skills} key={(s) => s.path}>
                {(skill) => <SkillRow skill={skill} />}
              </Each>
            </SettingsGroup>
          </View>
        )}
      </Each>
    </View>
  );

  function SkillRow(p: { skill: () => SkillEntry }) {
    const path = untracked(p.skill).path;
    const failure = computed(() => {
      const { id, agent } = want();
      return id === null || agent === null ? null : props.failure(id, agent, p.skill().name);
    });
    const open = signal(false);
    const described = () => p.skill().description !== "";
    const expanded = computed(() => open() && described());
    /** Told apart from the skill itself, so a list read again keeps the switch, and the focus on it. */
    const usable = computed(() => !p.skill().problem);
    return (
      <View testID={`skill:${path}`}>
        <View
          hoverStyle={described() ? { backgroundColor: rowHover() } : undefined}
          style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingRight: space(4), borderRadius: radius.control, ...tactile("background-color") }}
        >
          <View
            testID={`skill-name:${path}`}
            role={described() ? "button" : undefined}
            focusable={described()}
            accessibilityLabel={p.skill().name}
            accessibilityState={described() ? { expanded: expanded() } : undefined}
            tooltip={described() && !expanded() ? <View style={{ maxWidth: TIP_W }}>{tip(p.skill().description)}</View> : undefined}
            onPress={described() ? () => open.set(!open()) : undefined}
            focusVisibleStyle={{ backgroundColor: rowFocus() }}
            style={{ flex: 1, minWidth: 0, minHeight: ROW_H, justifyContent: "center", paddingLeft: space(4), borderRadius: radius.control }}
          >
            <Text class={p.skill().enabled ? "text-foreground" : "text-muted-foreground"} style={{ ...body, numberOfLines: 1, fontWeight: type.bodyStrong.weight }}>
              {p.skill().name}
            </Text>
          </View>
          {usable() ? (
            <ToggleSwitch
              testID={`skill-toggle:${path}`}
              checked={() => p.skill().enabled}
              disabled={() => !isOnline() || listError() !== null}
              busy={() => !fresh()}
              accessibilityLabel={t("skills.enabled", { name: p.skill().name })}
              onChange={(enabled) => {
                const agent = want().agent;
                if (agent !== null) flip({ agent, name: p.skill().name, enabled });
              }}
            />
          ) : null}
        </View>
        {p.skill().problem ? (
          <Text testID={`skill-problem:${path}`} class="text-destructive" style={{ ...small, ...below }}>
            {t("skills.problem", { reason: p.skill().problem! })}
          </Text>
        ) : null}
        {failure() !== null ? (
          <View style={below}>
            <Failure testID={`skill-error:${path}`} detail={failure()!} />
          </View>
        ) : null}
        {expanded() ? <Description skill={p.skill} /> : null}
      </View>
    );
  }

  function Description(p: { skill: () => SkillEntry }) {
    const shown = createAnimatedValue(0);
    const offset = createAnimatedValue(-NUDGE / 2);
    void rise(shown, offset, duration("indicator"));
    return (
      <View style={{ ...below, opacity: shown, translate: [0, offset] }}>
        <Text testID={`skill-description:${untracked(p.skill).path}`} class="text-muted-foreground" style={small}>
          {p.skill().description}
        </Text>
      </View>
    );
  }

  function Failure(p: { testID: string; detail?: string }) {
    return (
      <View testID={p.testID} role="alert" style={{ gap: space(1) }}>
        <Text class="text-destructive" style={small}>
          {t("skills.error.failed")}
        </Text>
        {p.detail !== undefined ? (
          <Text class="text-destructive" style={small}>
            {p.detail}
          </Text>
        ) : null}
      </View>
    );
  }
}
