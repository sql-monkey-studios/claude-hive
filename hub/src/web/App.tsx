import { type ReactNode, useEffect, useRef, useState } from "react";
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from "motion/react";
import { Num, Reveal, useItemMotion, useT } from "./motion";
import { PLANS, PLAN_LABEL, hiveBudget, type Plan } from "../shared/budget";
import { DECISION_TEXT_MAX, QUESTION_CHARS_MAX } from "../shared/types";
import type { Lane, AccountNow, Epic, AccountLimits, AccountState, ChannelMessage, LimitsUpdate, Me, ProjectState, ProjectSummary, StudioSettings, StudioState, TicketMakerMode, DecisionBlock, DecisionItem, PriorDecision, SettledEntryView, SettledReply, Ticket } from "../shared/types";
import { paceChip } from "../shared/pace";
import type { Health } from "../shared/health";
import { recommendedOption } from "../shared/core/decisions";
import { BEACON_STALE_SEC, NO_LIMITS, RELEASE_RE, isStudioOwner } from "../shared/types";
import { DEFAULT_ABSENT_HOURS, DEFAULT_MODELS, DEFAULT_OVERLOAD_HOURS, DEFAULT_ROLLOUT, EFFORTS, MAX_ABSENT_HOURS, MAX_OVERLOAD_HOURS, ROLLOUT_RANGE, type Effort, type JobModel, type ModelJob, type Rollout } from "../shared/core/config";
import { Markdown } from "./Chat";
import { StudioWhatsNew, WhatsNew } from "./WhatsNew";
import { LoginRequired, ago, answerDecision, clock, getJson, getSettled, postJson, putJson, retractSettled, sendJson, refreshAll, resetLabel, useNow, useProjectState, useStudioState } from "./api";
import { Chat } from "./Chat";
import { Hex } from "./Hex";
import { Cell, EpicTree } from "./Tree";
import { Tour } from "./Tour";
import { TOUR_EVENT } from "./tour-logic";

/** the Overview tab's key: "studio" keeps the hive-wide chat history and health scope it always had (#469) */
const STUDIO_TAB = "studio";
const SETTINGS_TAB = "settings";
const tabOfHash = (h: string) => (h === "overview" || h === "studio" ? STUDIO_TAB : h);
const hashOfTab = (t: string) => (t === STUDIO_TAB ? "overview" : t);

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [needLogin, setNeedLogin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<string>(() => tabOfHash(decodeURIComponent(location.hash.slice(1))) || STUDIO_TAB);
  const known = (a: string, p: ProjectSummary[]) => a === STUDIO_TAB || a === SETTINGS_TAB || p.some((x) => x.id === a);

  useEffect(() => {
    Promise.all([getJson<Me>("/api/me"), getJson<ProjectSummary[]>("/api/projects")])
      .then(([m, p]) => {
        setMe(m);
        setProjects(p);
        document.title = `${m.hiveName} · ${m.studioName}`;
        setActive((a) => (known(a, p) ? a : STUDIO_TAB));
      })
      .catch((e) => (e instanceof LoginRequired ? setNeedLogin(true) : setError(String(e))));
  }, []);

  // the tabs follow the hive's projects.json, and their decision counts follow each project (#468)
  useEffect(() => {
    if (!me) return;
    const t = setInterval(() => {
      getJson<ProjectSummary[]>("/api/projects")
        .then((p) => {
          setProjects(p);
          setActive((a) => (known(a, p) ? a : STUDIO_TAB));
        })
        .catch(() => {});
    }, 60_000);
    return () => clearInterval(t);
  }, [me]);

  // the chat column sits sticky right under the header; publish the header's height for it
  const top = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = top.current;
    if (!el) return;
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty("--top-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, [me]);

  useEffect(() => {
    history.replaceState(null, "", `#${encodeURIComponent(hashOfTab(active))}`);
  }, [active]);

  // the overview's project hexes link to their tabs; old #studio links land on Overview
  useEffect(() => {
    const go = () => {
      const h = decodeURIComponent(location.hash.slice(1));
      if (h) setActive(tabOfHash(h));
    };
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, []);

  const t = useT();
  if (needLogin) return <Login />;
  if (error) return <div className="center muted">Couldn't reach the hub: {error}</div>;
  if (!me) return <div className="center muted">Waking the hive…</div>;

  const settings = active === SETTINGS_TAB;
  const tab = (key: string, label: ReactNode, extra?: { title?: string; className?: string; tour?: string }) => (
    <button key={key} data-tour={extra?.tour} className={`tab${key === active ? " on" : ""}${extra?.className ? ` ${extra.className}` : ""}`} onClick={() => setActive(key)} title={extra?.title}>
      {key === active && <motion.span layoutId="tab-on" className="tab-on" transition={t} />}
      <span className="tab-label">{label}</span>
    </button>
  );

  return (
    <MotionConfig reducedMotion="user">
      <div className={settings ? "app no-chat" : "app"}>
        <header className="top" ref={top}>
          <div className="brand">
            <Hex />
            <div>
              <div className="brand-name">{me.hiveName}</div>
              <div className="brand-sub">{me.studioName}</div>
            </div>
          </div>
          <nav className="tabs" aria-label="Tabs">
            {tab(STUDIO_TAB, "Overview")}
            {projects.map((p) =>
              tab(
                p.id,
                <>
                  {p.name}
                  {p.paused && <span className="tab-paused">paused</span>}
                  {!!p.decisions && (
                    <span className={p.fire ? "tab-count fire" : "tab-count"} aria-label={`${p.decisions} open decision${p.decisions === 1 ? "" : "s"}${p.fire ? ", and an open fire" : ""}`}>
                      <Num value={p.decisions} />
                    </span>
                  )}
                </>,
                { title: p.paused ? `${p.name} is paused: the hive starts no new work there` : undefined },
              ),
            )}
            {tab(SETTINGS_TAB, "Settings", { className: "tab-settings", tour: "settings" })}
          </nav>
          <HealthLight scope={settings ? STUDIO_TAB : active} />
          <RefreshButton />
          <AvatarMenu login={me.login} />
        </header>
        <div className="body">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={active} className="content" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={t}>
              {active === STUDIO_TAB ? <Overview /> : settings ? <Settings login={me.login} /> : <Project id={active} />}
            </motion.div>
          </AnimatePresence>
          {!settings && <Chat me={me} tab={active} projects={projects} />}
        </div>
        <Tour projects={projects} active={active} overviewTab={STUDIO_TAB} settingsTab={SETTINGS_TAB} setActive={setActive} />
      </div>
    </MotionConfig>
  );
}

/** the signed-in member, with Log out one click away (#466) */
function AvatarMenu({ login }: { login: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const t = useT(0.16);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <div className="who" ref={box}>
      <button className="who-btn" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} aria-label={`Signed in as ${login}`}>
        <img src={`https://github.com/${login}.png?size=64`} alt="" />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div className="who-menu" role="menu" initial={{ opacity: 0, y: -6, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -6, scale: 0.97 }} transition={t}>
            <div className="who-name">{login}</div>
            <button
              role="menuitem"
              className="who-item"
              autoFocus
              onClick={() => {
                setOpen(false);
                window.dispatchEvent(new Event(TOUR_EVENT));
              }}
            >
              Take the tour
            </button>
            <button role="menuitem" className="who-item" onClick={() => fetch("/auth/logout", { method: "POST" }).then(() => location.reload())}>
              Log out
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Login() {
  return (
    <div className="center login">
      <Hex size={48} />
      <h1>The hive</h1>
      <p className="muted">Sign in with a GitHub account that is a member of your hive.</p>
      <a className="btn" href="/auth/login">
        Sign in with GitHub
      </a>
    </div>
  );
}

function Project({ id }: { id: string }) {
  const { state, connected } = useProjectState(id);
  const now = useNow();
  const item = useItemMotion();
  const [activity, setActivity] = useState(false);
  if (!state) return <div className="center muted">Loading…</div>;
  // on the new hive (its config repo is a source) the fires are its open ones and the log is what the hive did
  const onHive = !!state.sources.hive;
  return (
    <main className="grid">
      <div className="alerts">
        <Sources state={state} connected={connected} now={now} />
        <AnimatePresence initial={false}>
          {state.fires.length > 0 && (
            <motion.section key="fires" className="fires" role="alert" initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, height: 0 }} transition={item.transition}>
              <h2>
                🔥 <Num value={state.fires.length} /> {state.fires.length === 1 ? "fire" : "fires"} <span className="small">{onHive ? "open" : "in the last 24h"}</span>
              </h2>
              <ul className="list">
                <AnimatePresence initial={false}>
                  {[...state.fires].reverse().map((f) => (
                    <motion.li key={f.id} className="fire" {...item} initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }}>
                      <span className="time">{clock(f.time)}</span> <b>{f.from}</b> {f.text}
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
            </motion.section>
          )}
        </AnimatePresence>
      </div>
      <section className="panel decisions" data-tour="decisions">
        <h2>
          Decisions <span className="count"><Num value={state.decisions.length} /></span>
        </h2>
        {state.decisions.length === 0 ? <p className="calm">Nothing to decide.</p> : <DecisionList project={state.id} items={state.decisions} />}
        {state.intake && state.intake.state !== "on" && <p className="muted small">Discord intake off: {state.intake.reason}</p>}
      </section>
      <section className="panel map" data-tour="roadmap">
        <h2>Roadmap</h2>
        <EpicTree epics={state.epics} gates={state.gates} repo={state.repo} scope={state.id} />
      </section>
      <section className="panel tickets" data-tour="tickets">
        <h2>
          Tickets <span className="count"><Num value={state.tickets.length} /></span>
        </h2>
        <Tickets project={state.id} tickets={state.tickets} prs={state.prs} merges={state.merges} now={now} />
      </section>
      <section className="panel settled" data-tour="settled">
        <SettledView key={state.id} repo={state.repo} />
      </section>
      <section className="panel stream">
        <button className="section-toggle" aria-expanded={activity} onClick={() => setActivity((o) => !o)}>
          <h2>{onHive ? "Activity" : "Hive log"}</h2>
        </button>
        <Reveal open={activity}>
          <Stream messages={state.stream} empty={onHive ? "Quiet for 7 days." : undefined} />
        </Reveal>
      </section>
    </main>
  );
}

function Sources({ state, connected, now }: { state: ProjectState; connected: boolean; now: number }) {
  const bad = [
    !connected && "Reconnecting to the hub…",
    !state.sources.github.ok && `GitHub: ${state.sources.github.error}`,
    !state.sources.channel.ok && `Channel: ${state.sources.channel.error}`,
    state.sources.hive && !state.sources.hive.ok && `Hive config: ${state.sources.hive.error}`,
  ].filter(Boolean) as string[];
  if (bad.length === 0) return null;
  return (
    <div className="banner" role="status">
      {bad.join(" · ")}
      {state.sources.github.at && <span className="muted"> · GitHub last read {ago(now - state.sources.github.at)}</span>}
    </div>
  );
}

function Bar({ label, pct, reset }: { label: string; pct: number | null; reset: string }) {
  const v = pct ?? 0;
  const level = v >= 90 ? "hot" : v >= 70 ? "warm" : "ok";
  return (
    <div className="bar">
      <div className="bar-head">
        <span>{label}</span>
        <span>
          {pct === null ? "?" : `${pct}%`}
          {reset && <span className="muted"> · resets {reset}</span>}
        </span>
      </div>
      <div className="track" role="meter" aria-valuenow={v} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div className={`fill ${level}`} style={{ width: `${Math.min(v, 100)}%` }} />
      </div>
    </div>
  );
}

type StudioAccount = StudioState["accounts"][number];

/**
 * One account, once (#467): name, role and switch on top; what it is doing and its usage in the middle; its stops read-only
 * in an always-open form for members (#478). Pills only for states (#464): Triagemaster, Paused / Switched out, pace. Everything else reads as text.
 */
export function AccountCard({ a, rank, now, tmGames, locked, busy, canEdit, onToggle, onUp, onDown, onSave, drag }: {
  a: StudioAccount;
  rank: number;
  now: number;
  /** null: not triagemaster; "": triagemaster of every game; else the games it holds the role in */
  tmGames: string | null;
  locked: boolean;
  busy: { toggle: boolean; limits: boolean };
  canEdit: boolean;
  onToggle: (on: boolean) => void;
  onUp?: () => void;
  onDown?: () => void;
  onSave: (l: LimitsUpdate | null, p: Plan | null) => void;
  drag: { draggable: boolean; onDragStart: React.DragEventHandler; onDragOver: React.DragEventHandler; onDrop: React.DragEventHandler };
}) {
  const c = a.card;
  const u = c?.usage ?? null;
  const stale = u?.at ? now - u.at >= BEACON_STALE_SEC : false;
  const pc = c ? paceChip(u, c.lastSeen, now) : null;
  return (
    <li className={a.active ? "acct" : "acct out"} {...drag}>
      <div className="acct-head">
        <span className="rank">{rank}</span>
        <img src={`https://github.com/${a.handle}.png?size=48`} alt="" />
        <span className={c?.online ? "dot on" : "dot"} title={c?.online ? "online" : "offline"} />
        <span className="acct-name">
          <b>{a.displayName}</b>
          {a.displayName !== a.handle && <span className="muted"> @{a.handle}</span>}
        </span>
        {tmGames !== null && <span className="chip honey">Triagemaster{tmGames ? ` · ${tmGames}` : ""}</span>}
        {!a.active && <span className="chip warn">{c?.paused ? "Paused" : "Switched out"}</span>}
        {c?.overloaded && <span className="chip warn" title="Its machine starts no new work until this clears">Overloaded</span>}
        {pc && <span className={pc.cls}>{pc.label}</span>}
        <span className="acct-controls">
          <span className="arrows">
            <button className="icon" disabled={locked || !onUp} onClick={onUp} aria-label={`Move ${a.displayName} up`}>
              ↑
            </button>
            <button className="icon" disabled={locked || !onDown} onClick={onDown} aria-label={`Move ${a.displayName} down`}>
              ↓
            </button>
          </span>
          <label className={busy.toggle ? "switch busy" : "switch"}>
            <input type="checkbox" role="switch" checked={a.active} disabled={locked} onChange={(e) => onToggle(e.target.checked)} aria-label={`${a.displayName} in the hive`} />
            <span className="slider" />
            <span className="switch-label">{a.active ? "In" : "Out"}</span>
          </label>
        </span>
      </div>
      <NowLine activity={a.now} clock={now} />
      {u ? (
        <div className="acct-bars">
          <Bar label="5-hour" pct={u.fiveHour} reset={resetLabel(u.fiveHourReset)} />
          <Bar label="Weekly" pct={u.weekly} reset={resetLabel(u.weeklyReset, true)} />
        </div>
      ) : (
        c && <p className="muted small">No usage report yet.</p>
      )}
      <Limits handle={a.handle} limits={a.limits} plan={a.plan ?? "pro"} running={u?.agents ?? null} editable={canEdit} busy={busy.limits} disabled={locked} onSave={onSave} />
      {c && (
        <div className="muted small">
          {c.lastSeen ? `Seen ${ago(now - c.lastSeen)}` : "Never heard from"}
          {c.machines && c.machines.length > 0 && ` · on ${c.machines.join(", ")}`}
          {stale && u?.at && ` · usage ${ago(now - u.at)}`}
          {c.overloaded && ` · overloaded: ${c.overloaded}`}
        </div>
      )}
    </li>
  );
}

/**
 * what an account's session is doing now (#423): the reason its pass started (or why it is idle), its ticket or PR, branch
 * and latest step on one line; the steps are one click away. `activity` comes from the account's machine, `clock` is now.
 */
function NowLine({ activity, clock }: { activity: AccountNow | null | undefined; clock: number }) {
  const [open, setOpen] = useState(false);
  if (!activity) return null;
  const reason = !activity.running ? "not running" : (activity.why ?? activity.idle ?? "idle");
  return (
    <div className="now-line">
      <span className="now-text">
        <span className="muted">now:</span> {reason}
        {activity.ref && <b> {activity.ref}</b>}
        {activity.branch && <span className="muted small"> on {activity.branch}</span>}
        {activity.latest && <span className="muted small"> · {activity.latest}</span>}
      </span>
      <span className="muted small">
        {activity.machine} · {ago(clock - activity.at)}
      </span>
      {activity.steps.length > 0 && (
        <button type="button" className="now-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "hide steps" : `steps (${activity.steps.length})`}
        </button>
      )}
      <Reveal open={open} as="ol" className="now-steps">
        {activity.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </Reveal>
    </div>
  );
}

const stateClass: Record<Ticket["state"], string> = {
  queued: "chip",
  working: "chip honey",
  "in review": "chip",
  "review passed": "chip good",
  "review blocked": "chip bad",
};

const LANES: { key: string; title: string; states: Ticket["state"][] }[] = [
  { key: "todo", title: "Not started", states: ["queued"] },
  { key: "dev", title: "In dev", states: ["working"] },
  { key: "accept", title: "Acceptance", states: ["review blocked", "in review", "review passed"] },
];

function Tickets({ project, tickets, prs, merges, now }: { project: string; tickets: Ticket[]; prs: ProjectState["prs"]; merges: ProjectState["merges"]; now: number }) {
  // open PRs no in-flight ticket points at (plans, tooling, hand-made PRs) still wait for acceptance
  const linked = new Set(tickets.flatMap((t) => (t.pr ? [t.pr.number] : [])));
  const loose = prs.filter((p) => !linked.has(p.number));
  const item = useItemMotion();
  return (
    <div className="lanes">
      <LayoutGroup id={`lanes-${project}`}>
        {LANES.map((lane) => {
          const items = tickets
            .filter((t) => lane.states.includes(t.state))
            .sort((a, b) => lane.states.indexOf(a.state) - lane.states.indexOf(b.state));
          const count = items.length + (lane.key === "accept" ? loose.length : 0);
          return (
            <div key={lane.key} className={`lane lane-${lane.key}`}>
              <h3 className="lane-head">
                {lane.title} <span className="count"><Num value={count} /></span>
              </h3>
              {count === 0 && <p className="calm small">Empty.</p>}
              <ul className="list tickets-list">
                <AnimatePresence initial={false}>
                  {items.map((t) => (
                    // one layoutId per ticket: when its state changes it glides from its old lane to its new one
                    <TicketRow key={t.number} t={t} showState={lane.key === "accept"} />
                  ))}
                  {lane.key === "accept" &&
                    loose.map((p) => (
                      <motion.li key={`pr${p.number}`} className="ticket" layoutId={`pr-${project}-${p.number}`} {...item}>
                        <div className="ticket-main">
                          <a href={p.url} target="_blank" rel="noreferrer" className="num">
                            PR #{p.number}
                          </a>{" "}
                          <span className="title">{p.title}</span>
                        </div>
                        <div className="chips">
                          <span className={prClass[p.state]}>{p.state === "review passed" ? "ready to merge" : p.state}</span>
                          {p.draft && <span className="chip">draft</span>}
                          {p.author && <span className="muted small">{p.author}</span>}
                        </div>
                      </motion.li>
                    ))}
                </AnimatePresence>
              </ul>
            </div>
          );
        })}
      </LayoutGroup>
      <WhatsNew project={project} now={now} mergedCount={merges.length} />
    </div>
  );
}

function TicketRow({ t, showState }: { t: Ticket; showState: boolean }) {
  const item = useItemMotion();
  return (
    <motion.li className="ticket" layoutId={`ticket-${t.number}`} {...item} layout>
      <div className="ticket-main">
        <a href={t.url} target="_blank" rel="noreferrer" className="num">
          #{t.number}
        </a>{" "}
        <span className="title">{t.title}</span>
      </div>
      <div className="chips">
        {t.priority && <span className={t.priority === "critical" || t.priority === "high" ? "chip bad" : "chip"}>{t.priority}</span>}
        {showState && <span className={stateClass[t.state]}>{t.state === "review passed" ? "ready to merge" : t.state}</span>}
        {t.conflictRisk && <span className="chip warn">conflict-risk</span>}
        {(t.claimedBy ?? t.assignee) && <span className="muted small">{t.claimedBy ?? t.assignee}</span>}
        {t.pr && (
          <a href={t.pr.url} target="_blank" rel="noreferrer" className="small">
            PR #{t.pr.number}
          </a>
        )}
      </div>
    </motion.li>
  );
}

/** prefill the hive chat (opens and expands it) */
export function compose(text: string) {
  window.dispatchEvent(new CustomEvent("hub:compose", { detail: text }));
}

const DEC_SHOWN = 4;

export function DecisionList({ project, items }: { project: string; items: DecisionItem[] }) {
  const [all, setAll] = useState(false);
  const questions = items.filter((d) => d.kind === "question");
  const suggestions = items.filter((d) => d.kind === "suggestion");
  const shown = (list: DecisionItem[]) => (all ? list : list.slice(0, DEC_SHOWN));
  return (
    <>
      {questions.length > 0 && (
        <>
          <h3 className="sub">Waiting on a human</h3>
          <ul className="list sugg-list">
            <AnimatePresence initial={false}>
              {shown(questions).map((d) => (
                <DecisionCard key={d.number} project={project} d={d} />
              ))}
            </AnimatePresence>
          </ul>
        </>
      )}
      {suggestions.length > 0 && (
        <>
          <h3 className="sub">From Discord</h3>
          <ul className="list sugg-list">
            <AnimatePresence initial={false}>
              {shown(suggestions).map((d) => (
                <DecisionCard key={d.number} project={project} d={d} />
              ))}
            </AnimatePresence>
          </ul>
        </>
      )}
      {(questions.length > DEC_SHOWN || suggestions.length > DEC_SHOWN) && (
        <button className="link dec-more" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </>
  );
}

/** how long a decision has waited, as the panel words it: "waiting 3 d", "waiting 5 h"; null when unknown */
export function waitingFor(since: number | null, now: number = Date.now() / 1000): string | null {
  if (since === null) return null;
  const s = Math.max(0, now - since);
  if (s >= 86_400) return `waiting ${Math.floor(s / 86_400)} d`;
  if (s >= 3_600) return `waiting ${Math.floor(s / 3_600)} h`;
  return "waiting under 1 h";
}

/** an item filed from a recorded call (#537): who raised it, the transcript lines it came from, and the call notes */
function CallSource({ d }: { d: DecisionItem }) {
  if (!d.call) return null;
  const { quotes, notesUrl } = d.call;
  return (
    <div className="call-source">
      <p className="muted small">
        From a recorded call{d.author ? <>, raised by <b>{d.author}</b></> : null}
        {d.channel ? ` in #${d.channel}` : ""}
        {notesUrl && (
          <>
            {" · "}
            <a href={notesUrl} target="_blank" rel="noreferrer">
              call notes
            </a>
          </>
        )}
      </p>
      {quotes.length > 0 && (
        <blockquote className="sugg-quote call-quotes">
          {quotes.map((q, i) => (
            <div key={i}>{q}</div>
          ))}
        </blockquote>
      )}
    </div>
  );
}

/** the ticket one click away, how long it has waited, and what it blocks */
function ItemMeta({ d }: { d: DecisionItem }) {
  const waiting = waitingFor(d.waitingSince);
  return (
    <div className="sugg-meta">
      <a href={d.url} target="_blank" rel="noreferrer" className="num">
        #{d.number}
      </a>{" "}
      <span className="muted small">{d.title}</span>
      {waiting && <span className="muted small"> · {waiting}</span>}
      {d.blocking > 0 && <span className="muted small"> · blocks {d.blocking}</span>}
    </div>
  );
}

function DecisionCard({ project, d }: { project: string; d: DecisionItem }) {
  if (d.kind === "suggestion") return <SuggestionCard project={project} d={d} />;
  return d.block ? <BlockCard project={project} d={d} block={d.block} /> : <RewritingCard d={d} />;
}

/** send an answer with the card already gone (#480): `hide` runs first, `restore` brings the card back with the error if the send fails */
export async function sendOptimistic(post: () => Promise<unknown>, hide: () => void, restore: (message: string) => void): Promise<void> {
  hide();
  try {
    await post();
  } catch (e) {
    if (e instanceof LoginRequired) {
      location.reload();
      return;
    }
    restore(e instanceof Error ? e.message : String(e));
  }
}

/** an answered card leaves the list the moment the button is pressed (#480); it stays mounted so a failed send can bring it back with its typed text */
function useAnsweredMotion(answered: boolean) {
  const item = useItemMotion();
  return {
    ...item,
    animate: answered ? { opacity: 0, height: 0, paddingTop: 0, paddingBottom: 0, marginTop: 0, marginBottom: 0, borderWidth: 0 } : { opacity: 1, scale: 1, height: "auto" },
    style: answered ? { overflow: "hidden", pointerEvents: "none" as const } : undefined,
    "aria-hidden": answered || undefined,
  };
}

/** the answer the "Same answer" button posts: the ref only, which the recorder resolves (#565 TD4) */
export const sameAsBody = (ref: string) => ({ text: `Same as ${ref}` });

/** the hint of a question that looks like one the log already settled: that answer, and one button that posts "Same as <ref>" through `onSame` (a plain function, so a test can call it) */
export function PriorHint({ prior, number, busy, onSame }: { prior: PriorDecision; number: number; busy: boolean; onSame: (body: { text: string }) => void }) {
  return (
    <div className="dec-prior">
      <p className="dec-prior-answer">
        <span className="dec-label">{`Answered before (${prior.ref}, ${prior.date}): `}</span>
        {prior.answer}
      </p>
      <p className="muted small">{`It answered “${prior.question}”.`}</p>
      <button className="btn approve" onClick={() => onSame(sameAsBody(prior.ref))} disabled={busy} aria-label={`Same answer: post “${sameAsBody(prior.ref).text}” on #${number}`}>
        Same answer
      </button>
    </div>
  );
}

/** a block that cites `Prior decision: <ref>`: that entry as it stands now, so the member sees what answering will replace */
function PriorShown({ p }: { p: PriorDecision }) {
  return (
    <div className="dec-prior shown">
      <p className="dec-prior-answer">
        <span className="dec-label">{`Prior decision (${p.ref}, ${p.date}): `}</span>
        {p.answer}
      </p>
      <p className="muted small">{`It answered “${p.question}”.`}</p>
      {!p.current && <p className="small dec-prior-old">This decision is no longer current: it was replaced or retracted.</p>}
    </div>
  );
}

/**
 * a question with its decision block: each option is one button, the recommended one first and marked (#600), and Something else
 * is free text. The recommendation has a button of its own only when no option says it; with no options at all that is Yes.
 */
function BlockCard({ project, d, block }: { project: string; d: DecisionItem; block: DecisionBlock }) {
  const [busy, setBusy] = useState<string | null>(null);
  const item = useAnsweredMotion(busy !== null);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rec = recommendedOption(block.options, block.recommended);
  // `i` stays the option's place in the block: it is what the answer is sent as
  const options = block.options.map((text, i) => ({ text, i })).sort((x, y) => Number(y.i === rec) - Number(x.i === rec));
  const send = async (key: string, body: { option?: number; text?: string; expect?: string }) => {
    if (busy !== null) return;
    setError(null);
    await sendOptimistic(
      () => answerDecision(project, d.number, body),
      () => setBusy(key),
      (message) => {
        setError(message);
        setBusy(null);
      },
    );
  };
  return (
    <motion.li className="sugg" {...item}>
      <p className="dec-question">{block.question}</p>
      {block.context && <p className="dec-context">{block.context}</p>}
      {d.priorShown && <PriorShown p={d.priorShown} />}
      {d.prior && <PriorHint prior={d.prior} number={d.number} busy={busy !== null} onSame={(body) => void send("same", body)} />}
      <p className="dec-rec">
        <span className="dec-label">Recommended: </span>
        {block.recommended}
      </p>
      <CallSource d={d} />
      <ItemMeta d={d} />
      {writing ? (
        <form
          className="sugg-deny"
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) void send("other", { text: text.trim() });
          }}
        >
          <input autoFocus value={text} maxLength={DECISION_TEXT_MAX} onChange={(e) => setText(e.target.value)} placeholder="Your answer (posted on the ticket)" aria-label={`Answer for #${d.number}`} />
          <button type="submit" className="btn approve" disabled={busy !== null || !text.trim()}>
            Answer
          </button>
          <button type="button" className="btn ghost" onClick={() => { setText(""); setWriting(false); }} disabled={busy !== null}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="sugg-actions">
          {rec === null && (
            <button className="btn approve" onClick={() => void send("yes", { expect: block.recommended })} disabled={busy !== null}>
              {options.length ? "Go with the recommendation" : "✓ Yes"}
            </button>
          )}
          {options.map(({ text: o, i }) => (
            <button key={i} className={i === rec ? "btn approve" : "btn"} onClick={() => void send(`option-${i}`, { option: i, expect: o })} disabled={busy !== null}>
              {o}
              {i === rec && <span className="dec-pick"> · Recommended</span>}
            </button>
          ))}
          <button className="btn ghost" onClick={() => setWriting(true)} disabled={busy !== null}>
            Something else…
          </button>
          <button className="btn ghost" onClick={() => compose(`About ${project} #${d.number} (${d.title}): `)}>
            Discuss
          </button>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
    </motion.li>
  );
}

/** a question whose hand-off block is not written yet: its title and the ticket, nothing to answer */
function RewritingCard({ d }: { d: DecisionItem }) {
  const item = useItemMotion();
  return (
    <motion.li className="sugg" {...item}>
      <p className="muted">Being rewritten as a decision.</p>
      <ItemMeta d={d} />
    </motion.li>
  );
}

/** a Discord report waiting for a member's approval (or a decline) */
function SuggestionCard({ project, d }: { project: string; d: DecisionItem }) {
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const item = useAnsweredMotion(busy !== null);
  const [writing, setWriting] = useState<"approve" | "deny" | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const waiting = waitingFor(d.waitingSince);
  const send = async (verdict: "approve" | "deny") => {
    if (busy !== null) return;
    setError(null);
    await sendOptimistic(
      () => postJson(`/api/projects/${encodeURIComponent(project)}/decisions/${d.number}`, { verdict, text: writing && text.trim() ? text.trim() : undefined }),
      () => setBusy(verdict),
      (message) => {
        setError(message);
        setBusy(null);
      },
    );
  };
  return (
    <motion.li className="sugg" {...item}>
      <blockquote className="sugg-quote">“{d.quote || d.title}”</blockquote>
      <CallSource d={d} />
      <div className="sugg-meta">
        <span className="sugg-who">{d.author ?? "someone"}</span>
        {d.channel && <span className="muted small"> in #{d.channel}</span>}
        <span className="muted small"> · </span>
        <a href={d.url} target="_blank" rel="noreferrer" className="num">
          #{d.number}
        </a>{" "}
        <span className="muted small">{d.title}</span>
        {waiting && <span className="muted small"> · {waiting}</span>}
        {d.blocking > 0 && <span className="muted small"> · blocks {d.blocking}</span>}
      </div>
      {writing ? (
        <form
          className="sugg-deny"
          onSubmit={(e) => {
            e.preventDefault();
            void send(writing);
          }}
        >
          <input
            autoFocus
            value={text}
            maxLength={DECISION_TEXT_MAX}
            onChange={(e) => setText(e.target.value)}
            placeholder={writing === "deny" ? "Reason (optional, shared on the ticket)" : "Note (optional)"}
            aria-label={`${writing === "deny" ? "Reason for declining" : "Note for"} #${d.number}`}
          />
          <button type="submit" className={writing === "deny" ? "btn deny" : "btn approve"} disabled={busy !== null}>
            {writing === "deny" ? "Decline" : "Approve"}
          </button>
          <button type="button" className="btn ghost" onClick={() => {
              setText("");
              setWriting(null);
            }} disabled={busy !== null}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="sugg-actions">
          <button className="btn approve" onClick={() => void send("approve")} disabled={busy !== null}>
            ✓ Approve
          </button>
          <button className="btn deny" onClick={() => {
              setText("");
              setWriting("deny");
            }} disabled={busy !== null}>
            ✕ Deny
          </button>
          <button className="btn ghost" onClick={() => compose(`About ${project} #${d.number} (${d.title}): `)}>
            Discuss
          </button>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
    </motion.li>
  );
}

function Stream({ messages, empty }: { messages: ChannelMessage[]; empty?: string }) {
  if (messages.length === 0) return <p className="calm">{empty ?? "Quiet."}</p>;
  return (
    <ol className="list stream-list">
      {[...messages].reverse().map((m) => (
        <li key={m.id}>
          <span className="time">{clock(m.time)}</span>
          <span className={`type t-${m.type.toLowerCase()}`}>{m.type}</span>
          <b>{m.from}</b> <span className="text">{m.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** an account's stops, workers and plan: the form is always shown to members who can edit (#478), a summary line for everyone else */
export function Limits({ handle, limits, plan, running, editable, busy, disabled, onSave }: {
  handle: string;
  limits: AccountLimits;
  plan: Plan;
  running: number | null;
  editable: boolean;
  busy: boolean;
  disabled: boolean;
  /** one save: the stops when they changed, the plan when it changed (sent one after the other, never at once) */
  onSave: (l: LimitsUpdate | null, p: Plan | null) => void;
}) {
  const str = (n: number | null) => (n === null ? "" : String(n));
  const [five, setFive] = useState(str(limits.fiveHour));
  const [week, setWeek] = useState(str(limits.weekly));
  const [workers, setWorkers] = useState(str(limits.maxWorkers ?? null));
  const [pl, setPl] = useState<Plan>(plan);
  const reset = () => {
    setFive(str(limits.fiveHour));
    setWeek(str(limits.weekly));
    setWorkers(str(limits.maxWorkers ?? null));
    setPl(plan);
  };
  useEffect(reset, [limits.fiveHour, limits.weekly, limits.maxWorkers, plan]);
  const parse = (s: string) => (s.trim() === "" ? null : Number(s));
  const valid = (n: number | null) => n !== null && Number.isInteger(n) && n >= 1 && n <= 100;
  const next = { fiveHour: parse(five), weekly: parse(week), maxWorkers: parse(workers) };
  const okWorkers = next.maxWorkers !== null && Number.isInteger(next.maxWorkers) && next.maxWorkers >= 1 && next.maxWorkers <= 6;
  const ok = valid(next.fiveHour) && valid(next.weekly) && okWorkers;
  const changedLimits = next.fiveHour !== limits.fiveHour || next.weekly !== limits.weekly || next.maxWorkers !== (limits.maxWorkers ?? null);
  const changed = changedLimits || pl !== plan;
  const summary = (
    <span className="limits-line muted small">
      Stops at 5h {limits.fiveHour ?? "?"}% · weekly {limits.weekly ?? "?"}% · up to {limits.maxWorkers ?? "?"} workers
      {running !== null && ` · ${running} running`} · {PLAN_LABEL[plan]}
    </span>
  );
  if (!editable) {
    return (
      <div className="limits">
        <div className="limits-row">{summary}</div>
      </div>
    );
  }
  return (
    <div className="limits">
      <form
        className="limits-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ok || !changed) return;
          onSave(changedLimits ? next : null, pl !== plan ? pl : null);
        }}
      >
        <label>
          5h %
          <input type="number" min={1} max={100} step={1} value={five} required onChange={(e) => setFive(e.target.value)} aria-label={`${handle} 5-hour stop, percent used`} />
        </label>
        <label title={`Ignored in the last hours before the weekly reset, so leftover usage gets spent`}>
          Weekly %
          <input type="number" min={1} max={100} step={1} value={week} required onChange={(e) => setWeek(e.target.value)} aria-label={`${handle} weekly stop, percent used`} />
        </label>
        <label title="The most workers this machine runs at once; fewer when the 5-hour window is going too fast">
          Max workers
          <input type="number" min={1} max={6} step={1} value={workers} required onChange={(e) => setWorkers(e.target.value)} aria-label={`${handle} max workers at once`} />
        </label>
        <label title="Weights this account's share of the hive's weekly budget">
          Plan
          <select value={pl} onChange={(e) => setPl(e.target.value as Plan)} aria-label={`${handle} Claude plan`}>
            {PLANS.map((p) => (
              <option key={p} value={p}>
                {PLAN_LABEL[p]}
              </option>
            ))}
          </select>
        </label>
        <button className="btn" type="submit" disabled={disabled || !ok || !changed}>
          {busy ? "Saving…" : "Save"}
        </button>
      </form>
    </div>
  );
}

/** where the newest release is on its way to every machine (#593); nothing when none is on its way */
function trialText(hive: NonNullable<StudioState["hive"]>): string | null {
  const t = hive.trial;
  if (!t || !hive.autoUpgrade) return null;
  const who = t.on ? `${t.on}'s machine` : "the first machine";
  if (t.stopped) return `${t.release} stopped: ${t.stopped}. The other machines stay on ${hive.release}.`;
  if (t.silent) return `${t.release} waits: ${who} has gone silent.`;
  return t.running ? `${who} is trying ${t.release}; the others follow once it stays healthy.` : `${who} is moving to ${t.release} first.`;
}

const ROLLOUT_ROWS: { key: keyof Rollout; label: string; hint: string }[] = [
  { key: "everyHours", label: "Release at most every (hours)", hint: "Merged changes to the machine software are grouped into one release this often." },
  { key: "healthyMinutes", label: "First machine healthy for (minutes)", hint: "One machine runs a new release this long with nothing newly failing before the others get it. A check that fails this long stops the release." },
  { key: "limitHours", label: "Stop a release after (hours)", hint: "If the first machine has not got there by then, the other machines stay where they are and the hive raises a fire." },
];

function RolloutField({ row, value, disabled, onSave }: { row: (typeof ROLLOUT_ROWS)[number]; value: number; disabled: boolean; onSave: (v: number) => void }) {
  const [min, max] = ROLLOUT_RANGE[row.key];
  return <NumberField label={row.label} hint={`${row.hint} Default ${DEFAULT_ROLLOUT[row.key]}.`} min={min} max={max} value={value} disabled={disabled} onSave={onSave} />;
}

/** one whole-number setting with its own Save */
function NumberField({ label, hint, min = 1, max, value, disabled, onSave }: { label: string; hint: string; min?: number; max: number; value: number; disabled: boolean; onSave: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const n = Number(text.trim());
  const ok = /^\d+$/.test(text.trim()) && n >= min && n <= max;
  return (
    <form
      className="setting"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && n !== value) onSave(n);
      }}
    >
      <label>
        <span className="setting-label" title={hint}>{label}</span>
        <input type="number" min={min} max={max} step={1} value={text} onChange={(e) => setText(e.target.value)} aria-label={label} />
        <button className="btn" type="submit" disabled={disabled || !ok || n === value}>Save</button>
      </label>
    </form>
  );
}

/** the hive's release pin and auto-upgrade (#379): machines move to the pinned release on their own */
export function HiveRelease({ hive, editable, busy, disabled, onSave }: {
  hive: NonNullable<StudioState["hive"]>;
  editable: boolean;
  busy: boolean;
  disabled: boolean;
  onSave: (u: { release?: string; autoUpgrade?: boolean; atlas?: boolean; absentHours?: number; overloadHours?: number; rollout?: Partial<Rollout>; costTrackerUrl?: string }) => void;
}) {
  const overloadHours = hive.overloadHours ?? DEFAULT_OVERLOAD_HOURS;
  const trial = trialText(hive);
  const [release, setRelease] = useState(hive.release);
  useEffect(() => setRelease(hive.release), [hive.release]);
  const ok = RELEASE_RE.test(release.trim());
  const [absent, setAbsent] = useState(String(hive.absentHours));
  useEffect(() => setAbsent(String(hive.absentHours)), [hive.absentHours]);
  const absentN = Number(absent.trim());
  const absentOk = /^\d+$/.test(absent.trim()) && absentN >= 1 && absentN <= MAX_ABSENT_HOURS;
  const costTrackerUrl = hive.costTrackerUrl ?? "";
  const [tracker, setTracker] = useState(costTrackerUrl);
  useEffect(() => setTracker(costTrackerUrl), [costTrackerUrl]);
  if (!editable)
    return (
      <p className="small">
        Release <b>{hive.release}</b> · auto-upgrade {hive.autoUpgrade ? "on" : "off"} · builds with {hive.atlas ? "Atlas" : "plain Claude Code"} · absent after <b>{hive.absentHours}</b> h · overload is a fire after <b>{overloadHours}</b> h
        {trial && <> · {trial}</>}
      </p>
    );
  return (
    <div className="settings">
      <form
        className="setting"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && release.trim() !== hive.release) onSave({ release: release.trim() });
        }}
      >
        <label>
          <span className="setting-label" title="The claude-hive release every machine runs, e.g. v2.0.0. Machines move to it within a few minutes.">Release</span>
          <input type="text" value={release} onChange={(e) => setRelease(e.target.value)} aria-label="Hive release tag" spellCheck={false} />
          <button className="btn" type="submit" disabled={disabled || !ok || release.trim() === hive.release}>
            {busy ? "Saving…" : "Save"}
          </button>
        </label>
      </form>
      <div className="setting">
        <div className="setting-row">
          <span className="setting-label" title="On: the hive releases merged changes by itself, one machine tries each release first, and the rest follow. Off: machines stay on the release above.">Auto-upgrade</span>
          <label className="switch">
            <input type="checkbox" role="switch" checked={hive.autoUpgrade} disabled={disabled} onChange={(e) => onSave({ autoUpgrade: e.target.checked })} aria-label="Auto-upgrade" />
            <span className="slider" />
            <span className="switch-label">{hive.autoUpgrade ? "On" : "Off"}</span>
          </label>
        </div>
        {trial && <p className="setting-help muted small">{trial}</p>}
      </div>
      {hive.autoUpgrade && ROLLOUT_ROWS.map((row) => <RolloutField key={row.key} row={row} value={hive.rollout[row.key]} disabled={disabled} onSave={(v) => onSave({ rollout: { [row.key]: v } })} />)}
      <div className="setting">
        <div className="setting-row">
          <span className="setting-label">Build with Atlas</span>
          <label className="switch">
            <input type="checkbox" role="switch" checked={hive.atlas} disabled={disabled} onChange={(e) => onSave({ atlas: e.target.checked })} aria-label="Build with Atlas" />
            <span className="slider" />
            <span className="switch-label">{hive.atlas ? "On" : "Off"}</span>
          </label>
        </div>
        <p className="setting-help muted small">
          Atlas is Jahnel Group's Claude Code plugin for planning, building and reviewing work. Turn this on only if every account in the hive gets Atlas through
          Jahnel Group's Claude organization. Off, the hive builds tickets with plain Claude Code: test-first, with its own review.
        </p>
      </div>
      <form
        className="setting"
        onSubmit={(e) => {
          e.preventDefault();
          if (absentOk && absentN !== hive.absentHours) onSave({ absentHours: absentN });
        }}
      >
        <label>
          <span className="setting-label" title={`No machine report for this long counts as absent: the triagemaster hands its tickets to the others, who continue from its branch or PR. A paused account hands its own tickets over first. Default ${DEFAULT_ABSENT_HOURS} h.`}>
            Absent after (hours)
          </span>
          <input type="number" min={1} max={MAX_ABSENT_HOURS} step={1} value={absent} onChange={(e) => setAbsent(e.target.value)} aria-label="Hours without a machine report before an account is absent" />
          <button className="btn" type="submit" disabled={disabled || !absentOk || absentN === hive.absentHours}>
            {busy ? "Saving…" : "Save"}
          </button>
        </label>
      </form>
      <NumberField
        label="Overloaded machine is a fire after (hours)"
        hint={`A busy or hot machine shows as overloaded on its account and starts no new work until it recovers. Only one that stays that way this long raises a fire. Default ${DEFAULT_OVERLOAD_HOURS} h.`}
        max={MAX_OVERLOAD_HOURS}
        value={overloadHours}
        disabled={disabled}
        onSave={(v) => onSave({ overloadHours: v })}
      />
      <form
        className="setting"
        onSubmit={(e) => {
          e.preventDefault();
          // the hub validates it and says why it refuses; the banner shows that
          if (tracker.trim() !== costTrackerUrl) onSave({ costTrackerUrl: tracker.trim() });
        }}
      >
        <label>
          <span className="setting-label" title="The studio's cost tracker, an https:// address. The Overview page links to it. Empty: no link.">
            Cost tracker address
          </span>
          <input type="text" className="address" value={tracker} onChange={(e) => setTracker(e.target.value)} aria-label="Cost tracker address" placeholder="https://" spellCheck={false} />
          <button className="btn" type="submit" disabled={disabled || tracker.trim() === costTrackerUrl}>
            {busy ? "Saving…" : "Save"}
          </button>
        </label>
      </form>
    </div>
  );
}

/** the jobs that run on a model the hive chooses (#428), in the order the Models section shows them */
const MODEL_ROWS: { job: ModelJob; label: string; hint: string }[] = [
  { job: "devPass", label: "Dev pass", hint: "Works its assigned ticket: plans, starts workers, opens the PR." },
  { job: "reviewPass", label: "Review pass", hint: "Reviews another account's PR and approves or asks for fixes." },
  { job: "reviewRisky", label: "Review, risky PR", hint: "Review of a PR touching saves, networking/online, or logins/tokens." },
  { job: "tmPass", label: "Triagemaster pass", hint: "Coordinator: assigns tickets, spots stalls, files tickets from epics, writes decision items." },
  { job: "wake", label: "Messages only", hint: "Short pass started only by a channel message." },
  { job: "chat", label: "Site chat", hint: "Answers questions on the site chat; read-only." },
  { job: "summary", label: "What's new summary", hint: "Writes the site's What's new paragraph." },
];
const MODEL_CHOICES = ["haiku", "sonnet", "opus"];

/** the Models section (#428): a model and an effort select per job, the defaults beside them; a full claude-* id from the file is shown as it is */
export function HiveModels({ models, editable, disabled, onSave }: {
  models: Record<ModelJob, JobModel>;
  editable: boolean;
  disabled: boolean;
  onSave: (job: ModelJob, change: { model?: string; effort?: Effort }) => void;
}) {
  return (
    <div className="settings">
      {MODEL_ROWS.map(({ job, label, hint }) => {
        const { model, effort } = models[job];
        const dflt = DEFAULT_MODELS[job];
        const choices = MODEL_CHOICES.includes(model) ? MODEL_CHOICES : [...MODEL_CHOICES, model];
        return (
          <div className="setting" key={job}>
            <label>
              <span className="setting-label" title={hint}>
                {label}
              </span>
              <select value={model} disabled={!editable || disabled} onChange={(e) => onSave(job, { model: e.target.value })} aria-label={`${label} model`}>
                {choices.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <select value={effort} disabled={!editable || disabled} onChange={(e) => onSave(job, { effort: e.target.value as Effort })} aria-label={`${label} effort`}>
                {EFFORTS.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </select>
              <span className="muted small">
                default {dflt.model}, {dflt.effort}
              </span>
            </label>
          </div>
        );
      })}
    </div>
  );
}

/** add a project to the hive by its GitHub repo (#379) */
function AddProject({ disabled, busy, onAdd }: { disabled: boolean; busy: boolean; onAdd: (repo: string) => Promise<void> }) {
  const [repo, setRepo] = useState("");
  const ok = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo.trim());
  return (
    <form
      className="add-project"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) void onAdd(repo.trim()).then(() => setRepo(""));
      }}
    >
      <input type="text" placeholder="owner/repo" value={repo} onChange={(e) => setRepo(e.target.value)} aria-label="Project to add, owner/repo" spellCheck={false} />
      <button className="btn" type="submit" disabled={disabled || !ok}>
        {busy ? "Adding…" : "Add project"}
      </button>
    </form>
  );
}

const TICKET_MAKER_OPTIONS: { mode: TicketMakerMode; label: string; hint: string }[] = [
  { mode: "full", label: "Full", hint: "Also files its own ideas and bug hunts." },
  { mode: "suggestions", label: "Suggestions only", hint: "Files what people report, once approved." },
  { mode: "off", label: "Off", hint: "Files nothing." },
];

/** a member's own setting (#642): whether their session may answer decisions in bypass permissions mode without the prompt; `on` null is not loaded */
export function BypassSetting({ on, busy, onChange }: { on: boolean | null; busy: boolean; onChange: (on: boolean) => void }) {
  const name = "Answer decisions in bypass permissions mode";
  return (
    <div className="settings">
      <div className="setting">
        <div className="setting-row">
          <span className="setting-label">{name}</span>
          <label className={busy ? "switch busy" : "switch"}>
            <input type="checkbox" role="switch" checked={on === true} disabled={on === null || busy} onChange={(e) => onChange(e.target.checked)} aria-label={name} />
            <span className="slider" />
            <span className="switch-label">{on === null ? "…" : on ? "On" : "Off"}</span>
          </label>
        </div>
        <p className="setting-help muted small">
          Yours only. On, your own Claude Code session records your decision answers in bypass permissions mode without asking you to confirm. Text from a ticket or
          Discord reaches that session, so you accept that it could record an answer you did not give. Other members keep the prompt.
        </p>
      </div>
    </div>
  );
}

const MY_BYPASS = "/api/me/decide-bypass";

/** the signed-in member's own settings (#642): read and saved apart from the hive's, which every member sees alike */
function MySettings() {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getJson<{ on: boolean }>(MY_BYPASS).then((r) => setOn(r.on), (e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  const save = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      setOn((await putJson<{ on: boolean }>(MY_BYPASS, { on: next })).on);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel">
      <h2>Your settings</h2>
      {error && <p className="muted small" role="status">{error}</p>}
      <BypassSetting on={on} busy={busy} onChange={(next) => void save(next)} />
    </section>
  );
}

/** the hive's config (#469): accounts, hive settings, models, ticket-maker, project priority and what changed */
function Settings({ login }: { login: string }) {
  const { state, connected, setState } = useStudioState();
  const now = useNow();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!state) return <div className="center muted">Loading…</div>;
  // an older hub sends no members: read-only
  // on the new hive, signing in already took membership of its config repo
  const canEdit = !!state.hive || isStudioOwner(login, state.members ?? []);

  const run = async (key: string, f: () => Promise<StudioState>) => {
    setBusy(key);
    setError(null);
    try {
      setState(await f());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const toggle = (handle: string, active: boolean) =>
    run(`a:${handle}`, () => putJson<StudioState>(`/api/studio/accounts/${encodeURIComponent(handle)}`, { active }));
  const move = (i: number, to: number) => {
    if (to < 0 || to >= state.stack.length || to === i) return;
    const repos = state.stack.map((s) => s.repo);
    const [r] = repos.splice(i, 1);
    repos.splice(to, 0, r);
    void run("stack", () => putJson<StudioState>("/api/studio/stack", { repos }));
  };
  const reorder = (i: number, to: number) => {
    if (to < 0 || to >= state.accounts.length || to === i) return;
    const handles = state.accounts.map((a) => a.handle);
    const [h] = handles.splice(i, 1);
    handles.splice(to, 0, h);
    void run("order", () => putJson<StudioState>("/api/studio/order", { handles }));
  };
  const locked = !state.hive || busy !== null;
  const editLimits = !!state.hive && canEdit;
  const hiveProject = (repo: string) => state.hive?.projects.find((x) => x.repo.toLowerCase() === repo.toLowerCase()) ?? null;
  // the hub works out the holder per game; name the games when they differ
  const tmSplit = new Set((state.triagemasters ?? []).map((t) => t.handle)).size > 1;
  const tmGames = (handle: string): string | null => {
    const games = (state.triagemasters ?? []).filter((t) => t.handle === handle).map((t) => t.name);
    return games.length === 0 ? null : tmSplit ? games.join(", ") : "";
  };
  const problems = [!connected && "Reconnecting to the hub…", error].filter(Boolean);
  const readOnly = !canEdit && <p className="muted small">Only hive members can change these.</p>;

  return (
    <main className="grid settings-page">
      {problems.length > 0 && (
        <div className="banner" role="status">
          {problems.join(" · ")}
        </div>
      )}
      <section className="panel wide" data-tour="accounts">
        <h2>Accounts</h2>
        <ol className="list accts">
          {state.accounts.map((a, i) => (
            <AccountCard
              key={a.handle}
              a={a}
              rank={i + 1}
              now={now}
              tmGames={tmGames(a.handle)}
              locked={locked}
              busy={{ toggle: busy === `a:${a.handle}`, limits: busy === `l:${a.handle}` }}
              canEdit={editLimits}
              onToggle={(on) => void toggle(a.handle, on)}
              onUp={i > 0 ? () => reorder(i, i - 1) : undefined}
              onDown={i < state.accounts.length - 1 ? () => reorder(i, i + 1) : undefined}
              onSave={(limits, plan) =>
                void run(`l:${a.handle}`, async () => {
                  const at = `/api/studio/accounts/${encodeURIComponent(a.handle)}`;
                  let s = state;
                  if (limits) s = await putJson<StudioState>(`${at}/limits`, limits);
                  if (plan) s = await putJson<StudioState>(`${at}/plan`, { plan });
                  return s;
                })
              }
              drag={{
                draggable: !locked,
                onDragStart: (e) => e.dataTransfer.setData("text/plain", String(i)),
                onDragOver: (e) => e.preventDefault(),
                onDrop: (e) => {
                  e.preventDefault();
                  reorder(Number(e.dataTransfer.getData("text/plain")), i);
                },
              }}
            />
          ))}
        </ol>
      </section>
      <section className="panel" data-tour="hive-settings">
        <h2>Hive settings</h2>
        {readOnly}
        {state.hive ? (
          <HiveRelease
            hive={state.hive}
            editable={canEdit}
            busy={busy === "hive"}
            disabled={busy !== null}
            onSave={(update) => void run("hive", () => putJson<StudioState>("/api/studio/hive", update))}
          />
        ) : (
          <p className="muted small">Waiting for the config repo.</p>
        )}
      </section>
      <MySettings />
      {state.hive && (
        <section className="panel" data-tour="models">
          <h2>Models</h2>
          {readOnly}
          <HiveModels
            models={state.hive.models}
            editable={canEdit}
            disabled={busy !== null}
            onSave={(job, change) => void run("hive", () => putJson<StudioState>("/api/studio/hive", { models: { [job]: change } }))}
          />
        </section>
      )}
      <section className="panel" data-tour="ticket-maker">
        <h2>Ticket-maker</h2>
        {readOnly}
        <ul className="list tmaker">
          {(state.ticketMaker ?? []).map((g) => (
            <li key={g.repo} className="tmaker-row">
              <b className="tmaker-name">{g.name}</b>
              <span className="tm-seg" role="radiogroup" aria-label={`${g.name} ticket-maker`}>
                {TICKET_MAKER_OPTIONS.map((o) => (
                  <button
                    key={o.mode}
                    type="button"
                    role="radio"
                    aria-checked={g.mode === o.mode}
                    className={`tm-opt${g.mode === o.mode ? " on" : ""}`}
                    disabled={locked || !canEdit || busy === `tmaker:${g.repo}`}
                    onClick={() => g.mode !== o.mode && void run(`tmaker:${g.repo}`, () => putJson<StudioState>("/api/studio/ticket-maker", { repo: g.repo, mode: o.mode }))}
                  >
                    {o.label}
                  </button>
                ))}
              </span>
              <span className="muted small tmaker-hint">{TICKET_MAKER_OPTIONS.find((o) => o.mode === g.mode)?.hint}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="panel" data-tour="priority">
        <h2>Project priority</h2>
        <ol className="list stack">
          {state.stack.map((p, i) => (
            <li
              key={p.repo}
              className="stack-item"
              draggable={!locked}
              onDragStart={(e) => e.dataTransfer.setData("text/plain", String(i))}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                move(Number(e.dataTransfer.getData("text/plain")), i);
              }}
            >
              <span className="rank">{i + 1}</span>
              <span className="grip" aria-hidden="true">
                ⋮⋮
              </span>
              <span className="stack-name">
                <b>{p.name}</b> <span className="muted small">{p.repo}</span>
              </span>
              {hiveProject(p.repo) && canEdit && (
                <span className="stack-actions">
                  <label className={busy === `p:${p.repo}` ? "switch busy" : "switch"} title="Paused: triage only, no new work; reviewed PRs still merge">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={!hiveProject(p.repo)!.paused}
                      disabled={busy !== null}
                      onChange={(e) => void run(`p:${p.repo}`, () => sendJson<StudioState>("PATCH", "/api/studio/projects", { repo: p.repo, paused: !e.target.checked }))}
                      aria-label={`${p.name} worked on`}
                    />
                    <span className="slider" />
                    <span className="switch-label">{hiveProject(p.repo)!.paused ? "Paused" : "On"}</span>
                  </label>
                  <button
                    className="icon"
                    disabled={busy !== null}
                    onClick={() => confirm(`Remove ${p.repo} from the hive? Machines stop working on it.`) && void run(`p:${p.repo}`, () => sendJson<StudioState>("DELETE", "/api/studio/projects", { repo: p.repo }))}
                    aria-label={`Remove ${p.name}`}
                  >
                    ✕
                  </button>
                </span>
              )}
              <span className="arrows">
                <button className="icon" disabled={locked || i === 0} onClick={() => move(i, i - 1)} aria-label={`Move ${p.name} up`}>
                  ↑
                </button>
                <button className="icon" disabled={locked || i === state.stack.length - 1} onClick={() => move(i, i + 1)} aria-label={`Move ${p.name} down`}>
                  ↓
                </button>
              </span>
            </li>
          ))}
        </ol>
        {state.hive && canEdit && <AddProject disabled={busy !== null} busy={busy === "add-project"} onAdd={(repo) => run("add-project", () => sendJson<StudioState>("POST", "/api/studio/projects", { repo }))} />}
      </section>
      <section className="panel wide">
        <h2>
          Changes <span className="muted small">last 7 days</span>
        </h2>
        {state.activity.length === 0 ? (
          <p className="calm">No changes yet.</p>
        ) : (
          <ul className="list">
            {[...state.activity].reverse().map((m) => (
              <li key={m.id}>
                <span className="time">{ago(now - m.time)}</span> <b>{m.from}</b> {m.text}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

/** the whole hive at once (#469): its weekly budget, every project's progress and what merged everywhere */
function Overview() {
  const { state, connected } = useStudioState();
  const now = useNow();
  if (!state) return <div className="center muted">Loading…</div>;
  return (
    <main className="grid overview">
      {!connected && (
        <div className="banner" role="status">
          Reconnecting to the hub…
        </div>
      )}
      <CostTrackerLink url={state.hive?.costTrackerUrl} />
      <section className="panel wide" data-tour="budget">
        <HiveBudget state={state} now={now} />
      </section>
      {state.lanes && (
        <section className="panel wide" data-tour="lanes">
          <h2>In development</h2>
          <HiveLanes lanes={state.lanes} now={now} />
        </section>
      )}
      <section className="panel wide map" data-tour="projects">
        <h2>Projects</h2>
        <StudioMap state={state} />
      </section>
      <StudioWhatsNew />
    </main>
  );
}

/** the link to the studio's cost tracker (#607): only when an address is set */
export function CostTrackerLink({ url }: { url?: string }) {
  if (!url) return null;
  return (
    <div className="cost-tracker">
      <a className="btn" href={url} target="_blank" rel="noopener noreferrer">Cost tracker</a>
    </div>
  );
}

/** who is building what (#493): a lane per switched-in account, then Humans, each card a ticket in development */
export function HiveLanes({ lanes, now }: { lanes: Lane[]; now: number }) {
  return (
    <div className="hive-lanes">
      {lanes.map((l) => (
        <div key={l.handle ?? "humans"} className={`hive-lane${l.kind === "humans" ? " humans" : ""}${l.active ? "" : " out"}`}>
          <h3>
            {l.label} <span className="muted small">{l.cards.length}</span>
            {!l.active && <span className="muted small"> · switched out</span>}
          </h3>
          {l.cards.length === 0 ? (
            <p className="calm small">Nothing in development.</p>
          ) : (
            <ul>
              {l.cards.map((c) => (
                <li key={`${c.project}#${c.number}`} className={`lane-card ${c.state.replace(" ", "-")}`}>
                  <span className="lane-project">{c.projectName}</span>
                  <a href={c.url} target="_blank" rel="noreferrer">
                    #{c.number} {c.title}
                  </a>
                  <span className="lane-meta">
                    {c.state === "review blocked" && <span className="chip bad">review blocked</span>}
                    {c.member && <span className="lane-member">{c.member}</span>}
                    <span className="muted small">{c.lastPush ? `pushed ${ago(now - c.lastPush)}` : "no push yet"}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

/** the hive's weekly budget (#470): one bar, a segment per switched-in account, sized by plan and stop */
function HiveBudget({ state, now }: { state: StudioState; now: number }) {
  const t = useT(0.3);
  const b = hiveBudget(
    state.accounts.map((a) => ({
      handle: a.handle,
      displayName: a.displayName,
      active: a.active,
      plan: a.plan ?? "pro",
      weekly: a.card?.usage?.weekly ?? null,
      weeklyStop: a.limits.weekly ?? 100,
      resetSpendHours: a.resetSpendHours ?? 24,
      weeklyResetAt: a.card?.usage?.weeklyReset ? Math.floor(Date.parse(a.card.usage.weeklyReset) / 1000) : null,
    })),
    now,
  );
  return (
    <div className="budget">
      <h2>
        Hive this week{" "}
        <span className="budget-left">{b.leftPct === null ? "no usage reports yet" : <><Num value={b.leftPct} suffix="%" /> left</>}</span>
      </h2>
      {b.segments.length === 0 ? (
        <p className="calm">No accounts switched in.</p>
      ) : (
        <div className="budget-bar" role="img" aria-label={`The hive's weekly budget: ${b.leftPct ?? "unknown"}% left`}>
          {b.segments.map((s) => (
            <div
              key={s.handle}
              className="budget-seg"
              style={{ flexGrow: s.share }}
              title={`${s.displayName} (${PLAN_LABEL[s.plan]}): ${s.weekly === null ? "no report" : `${s.weekly}% used`} of a ${s.stop}% stop${s.weeklyResetAt ? `, resets ${resetLabel(new Date(s.weeklyResetAt * 1000).toISOString(), true)}` : ""}`}
            >
              <motion.div className={`budget-used${s.used === null ? " unknown" : s.used >= 0.9 ? " hot" : s.used >= 0.7 ? " warm" : ""}`} initial={{ width: 0 }} animate={{ width: `${(s.used ?? 0) * 100}%` }} transition={t} />
              <span className="budget-name">{s.displayName}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const prClass: Record<ProjectState["prs"][number]["state"], string> = {
  "review blocked": "chip bad",
  "review passed": "chip good",
  "awaiting review": "chip",
};

function HealthLight({ scope }: { scope: string }) {
  const [health, setHealth] = useState<Health | null>(null);
  const [open, setOpen] = useState(false);
  const t = useT(0.16);
  useEffect(() => {
    let live = true;
    setHealth(null);
    setOpen(false);
    const load = () => getJson<Health>(`/api/health/${encodeURIComponent(scope)}`).then((h) => live && setHealth(h)).catch(() => {});
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [scope]);
  if (!health) return null;
  const word = health.level === "green" ? "Healthy" : health.level === "amber" ? "Needs a look" : "Needs attention";
  return (
    <div className={`health ${health.level}`}>
      <button className="health-btn" data-tour="health" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Hive health: ${word}${health.line ? `. ${health.line}` : ""}`} title={health.line ?? "Healthy"}>
        <span className="health-dot" />
        {health.line && <span className="health-line">{health.line}</span>}
      </button>
      <AnimatePresence>
      {open && (
        <motion.div className="health-pop" role="status" initial={{ opacity: 0, y: -6, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -6, scale: 0.98 }} transition={t}>
          <b>{word}</b>
          {health.reasons.length === 0 ? (
            <p className="muted small">Nothing to report.</p>
          ) : (
            <ul>
              {health.reasons.map((r) => (
                <li key={r.key} className={r.level}>
                  {r.scope ? `${r.scope}: ` : ""}
                  {r.text}
                </li>
              ))}
            </ul>
          )}
        </motion.div>
      )}
      </AnimatePresence>
    </div>
  );
}

function RefreshButton() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await refreshAll();
    } catch (e) {
      if (e instanceof LoginRequired) location.reload();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className={`refresh${busy ? " busy" : ""}${failed ? " failed" : ""}`} onClick={go} disabled={busy} title="Refresh from GitHub now" aria-label="Refresh">
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span>{busy ? "Refreshing" : failed ? "Retry" : "Refresh"}</span>
    </button>
  );
}

/** a hex cell that fills with honey from the bottom as its work closes */
function StudioMap({ state }: { state: StudioState }) {
  const projects = state.progress;
  if (projects.length === 0) return <p className="calm">No projects yet.</p>;
  return (
    <div className="comb comb-games">
      {projects.map((g) => (
        <Cell
          key={g.id}
          big
          percent={g.percent}
          label={g.name}
          sub={g.epics ? `${g.done}/${g.epics} epics · ${g.underway} underway` : "no epics yet"}
          href={`#${encodeURIComponent(g.id)}`}
          state={g.percent === 100 ? "done" : g.underway > 0 ? "underway" : "planned"}
        />
      ))}
    </div>
  );
}

// ---- the Settled section (#565 TD10): what the hive already decided, collapsed at the bottom; a member can delete one ----

export type SettledLoad = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ok"; reply: SettledReply };
export interface SettledActs {
  /** delete a settled decision: the hive no longer treats that question as answered */
  remove: (ref: string) => Promise<void>;
}
/** the reason the log keeps for a decision deleted on the site */
export const SETTLED_DELETE_WHY = "Deleted on the site";

/** the Settled section of a project's page: collapsed, and fetched once opened. The hub adds the hive-wide decisions on the studio project's page */
export function SettledView({ repo }: { repo: string }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [load, setLoad] = useState<SettledLoad>({ kind: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!open) return;
    let live = true;
    // typing waits a moment before asking, so each key press is not its own request
    const t = setTimeout(
      () =>
        getSettled({ project: repo, q, history: false, unconfirmed: false }).then(
          (reply) => live && setLoad({ kind: "ok", reply }),
          (e) => {
            if (e instanceof LoginRequired) location.reload();
            else if (live) setLoad({ kind: "error", message: e instanceof Error ? e.message : String(e) });
          },
        ),
      q ? 250 : 0,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [open, repo, q, tick]);
  const acts: SettledActs = { remove: (ref) => retractSettled(ref, SETTLED_DELETE_WHY).then(() => setTick((n) => n + 1)) };
  return (
    <>
      <button className="section-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <h2>
          Settled decisions {load.kind === "ok" && <span className="count">{load.reply.total}</span>}
        </h2>
      </button>
      <Reveal open={open}>
        <SettledBody q={q} onQ={setQ} load={load} acts={acts} />
      </Reveal>
    </>
  );
}

export function SettledBody({ q, onQ, load, acts }: { q: string; onQ: (q: string) => void; load: SettledLoad; acts: SettledActs }) {
  const reply = load.kind === "ok" ? load.reply : null;
  return (
    <>
      <input type="search" className="settled-search" value={q} onChange={(e) => onQ(e.target.value)} placeholder="Search settled decisions" aria-label="Search settled decisions" maxLength={QUESTION_CHARS_MAX} />
      {load.kind === "loading" && <p className="calm">Loading…</p>}
      {load.kind === "error" && (
        <p className="error small" role="alert">
          Could not load the settled decisions: {load.message}
        </p>
      )}
      {reply && reply.skipped.length > 0 && (
        <p className="settled-warn small" role="status">
          {`${reply.skipped.length} settled ${reply.skipped.length === 1 ? "file" : "files"} could not be read: `}
          {reply.skipped.map((k) => `${k.file} (${k.error})`).join(", ")}
        </p>
      )}
      {reply &&
        (reply.entries.length === 0 ? (
          <p className="calm">{q.trim() ? "Nothing settled matches." : "Nothing settled yet."}</p>
        ) : (
          <ul className="list settled-list">
            {reply.entries.map((e) => (
              <SettledEntry key={e.ref} e={e} readOnly={reply.readOnly} acts={acts} />
            ))}
          </ul>
        ))}
    </>
  );
}

function SettledEntry({ e, readOnly, acts }: { e: SettledEntryView; readOnly: boolean; acts: SettledActs }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    if (busy || !window.confirm(`Delete this settled decision, and any older answers it replaced? The hive may ask it again.\n\n${e.question}`)) return;
    setBusy(true);
    setError(null);
    try {
      await acts.remove(e.ref);
    } catch (err) {
      if (err instanceof LoginRequired) location.reload();
      else setError(err instanceof Error ? err.message : String(err));
    }
    setBusy(false);
  };
  return (
    <li className="settled-entry">
      <div className="settled-row">
        <div>
          <p className="settled-q">{e.question}</p>
          <p className="settled-a">{e.answer}</p>
          <p className="muted small settled-meta">{`${e.decidedBy.length ? e.decidedBy.join(", ") : "unknown"} · ${e.decidedOn} · ${e.ref}`}</p>
        </div>
        {!readOnly && e.status === "current" && (
          <button className="btn ghost deny" onClick={() => void remove()} disabled={busy} aria-label={`Delete ${e.ref}`}>
            Delete
          </button>
        )}
      </div>
      {error && <p className="error small" role="alert">{error}</p>}
    </li>
  );
}
