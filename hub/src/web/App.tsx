import { useEffect, useRef, useState } from "react";
import { DECISION_TEXT_MAX } from "../shared/types";
import type { AccountNow, Epic, AccountLimits, AccountState, ChannelMessage, LimitsUpdate, Me, ProjectState, ProjectSummary, StudioSettings, StudioState, TicketMakerMode, DecisionBlock, DecisionItem, Ticket } from "../shared/types";
import { paceChip } from "../shared/pace";
import type { Health } from "../shared/health";
import { BEACON_STALE_SEC, NO_LIMITS, RELEASE_RE, isStudioOwner } from "../shared/types";
import { DEFAULT_ABSENT_HOURS, DEFAULT_MODELS, EFFORTS, MAX_ABSENT_HOURS, type Effort, type JobModel, type ModelJob } from "../shared/core/config";
import { Markdown } from "./Chat";
import { StudioWhatsNew, WhatsNew } from "./WhatsNew";
import { LoginRequired, ago, clock, getJson, postJson, putJson, sendJson, refreshAll, resetLabel, useNow, useProjectState, useStudioState } from "./api";
import { Chat } from "./Chat";
import { Hex } from "./Hex";
import { Cell, EpicTree } from "./Tree";

const STUDIO_TAB = "studio";

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [needLogin, setNeedLogin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(() => decodeURIComponent(location.hash.slice(1)) || null);

  useEffect(() => {
    Promise.all([getJson<Me>("/api/me"), getJson<ProjectSummary[]>("/api/projects")])
      .then(([m, p]) => {
        setMe(m);
        setProjects(p);
        document.title = `${m.hiveName} · ${m.studioName}`;
        setActive((a) => (a && (a === STUDIO_TAB || p.some((x) => x.id === a)) ? a : (p[0]?.id ?? null)));
      })
      .catch((e) => (e instanceof LoginRequired ? setNeedLogin(true) : setError(String(e))));
  }, []);

  // the tabs follow the hive's projects.json: a project added there appears, one removed disappears, without a reload
  useEffect(() => {
    if (!me) return;
    const t = setInterval(() => {
      getJson<ProjectSummary[]>("/api/projects")
        .then((p) => {
          setProjects(p);
          setActive((a) => (a && (a === STUDIO_TAB || p.some((x) => x.id === a)) ? a : (p[0]?.id ?? STUDIO_TAB)));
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
    if (active) history.replaceState(null, "", `#${encodeURIComponent(active)}`);
  }, [active]);

  // the studio map's game hexes link to their tabs
  useEffect(() => {
    const go = () => {
      const h = decodeURIComponent(location.hash.slice(1));
      if (h) setActive(h);
    };
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, [active]);

  if (needLogin) return <Login />;
  if (error) return <div className="center muted">Couldn't reach the hub: {error}</div>;
  if (!me) return <div className="center muted">Waking the hive…</div>;

  return (
    <div className="app">
      <header className="top" ref={top}>
        <div className="brand">
          <Hex />
          <div>
            <div className="brand-name">{me.hiveName}</div>
            <div className="brand-sub">{me.studioName}</div>
          </div>
        </div>
        <nav className="tabs" aria-label="Projects">
          {projects.map((p) => (
            <button key={p.id} className={p.id === active ? "tab on" : "tab"} onClick={() => setActive(p.id)} title={p.paused ? `${p.name} is paused: the hive starts no new work there` : undefined}>
              {p.name}
              {p.paused && <span className="tab-paused">paused</span>}
            </button>
          ))}
          <button className={active === STUDIO_TAB ? "tab on" : "tab"} onClick={() => setActive(STUDIO_TAB)}>
            Studio
          </button>
        </nav>
        {active && <HealthLight scope={active} />}
        <RefreshButton />
        <div className="who">
          <img src={`https://github.com/${me.login}.png?size=64`} alt="" />
          <span>{me.login}</span>
          <button
            className="link"
            onClick={() => fetch("/auth/logout", { method: "POST" }).then(() => location.reload())}
            title="Log out"
          >
            Log out
          </button>
        </div>
      </header>
      <div className="body">
        <div className="content">{active === STUDIO_TAB ? <Studio login={me.login} /> : active && <Project id={active} />}</div>
        <Chat me={me} tab={active} projects={projects} />
      </div>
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
  if (!state) return <div className="center muted">Loading…</div>;
  // on the new hive (its config repo is a source) the fires are its open ones and the log is what the hive did
  const onHive = !!state.sources.hive;
  return (
    <main className="grid">
      <div className="alerts">
      <Sources state={state} connected={connected} now={now} />
      {state.fires.length > 0 && (
        <section className="fires" role="alert">
          <h2>
            🔥 {state.fires.length === 1 ? "1 fire" : `${state.fires.length} fires`} <span className="small">{onHive ? "open" : "in the last 24h"}</span>
          </h2>
          <ul className="list">
            {[...state.fires].reverse().map((f) => (
              <li key={f.id} className="fire">
                <span className="time">{clock(f.time)}</span> <b>{f.from}</b> {f.text}
              </li>
            ))}
          </ul>
        </section>
      )}
      </div>
      <section className="panel accounts">
        <h2>Accounts</h2>
        <div className="cards">
          {state.accounts.length === 0 && <p className="muted">{onHive ? "No accounts in the hive yet." : `No account confs found in ${state.repo}.`}</p>}
          {state.accounts.map((a) => (
            <AccountCard key={a.handle} a={a} now={now} />
          ))}
        </div>
      </section>
      <section className="panel decisions">
        <h2>
          Decisions <span className="count">{state.decisions.length}</span>
        </h2>
        {state.decisions.length === 0 && <p className="calm">Nothing to decide. Tickets waiting on a human and new Discord suggestions land here.</p>}
        {state.decisions.length > 0 && <DecisionList project={state.id} items={state.decisions} />}
        {state.intake && (
          <p className="muted">
            {state.intake.state === "on"
              ? `Discord intake reads #${state.intake.channel}${state.intake.reason ? `; ${state.intake.reason}` : ""}`
              : `Discord intake is off for this project: ${state.intake.reason}`}
          </p>
        )}
      </section>
      <section className="panel map">
        <h2>Roadmap</h2>
        <EpicTree epics={state.epics} gates={state.gates} repo={state.repo} scope={state.id} />
      </section>
      <section className="panel tickets">
        <h2>
          Tickets <span className="count">{state.tickets.length}</span>
        </h2>
        <Tickets project={state.id} tickets={state.tickets} prs={state.prs} merges={state.merges} now={now} />
      </section>
      <details className="panel stream">
        <summary>
          <h2>
            {onHive ? (
              <>
                Activity <span className="muted small">what the hive did: merges, FIREs, checks, triagemaster changes, last 7 days</span>
              </>
            ) : (
              <>
                Hive log <span className="muted small">what the sessions said to each other, last 24h</span>
              </>
            )}
          </h2>
        </summary>
        <Stream messages={state.stream} empty={onHive ? "Quiet. Nothing merged, raised or changed in the last 7 days." : undefined} />
      </details>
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

function AccountCard({ a, now }: { a: AccountState; now: number }) {
  const u = a.usage;
  const stale = u?.at ? now - u.at >= BEACON_STALE_SEC : false;
  const pc = paceChip(u, a.lastSeen, now);
  return (
    <article className={a.online && a.active !== false ? "card" : "card off"}>
      <div className="card-head">
        <span className={a.online ? "dot on" : "dot"} title={a.online ? "online" : "offline"} />
        <div className="card-name">
          <b>{a.displayName}</b>
          {a.displayName !== a.handle && <span className="muted"> @{a.handle}</span>}
        </div>
        {a.role === "triagemaster" && <span className="chip honey">Triagemaster</span>}
        {a.paused ? <span className="chip warn">Paused</span> : a.active === false && <span className="chip warn">Switched out</span>}
      </div>
      <div className="chips">
        {pc && <span className={pc.cls}>{pc.label}</span>}
        {a.maxWorkers != null && <span className="chip">up to {a.maxWorkers} worker{a.maxWorkers === 1 ? "" : "s"}</span>}
        {a.machines && a.machines.length > 0 && <span className="muted small">on {a.machines.join(", ")}</span>}
        {u?.ticketMaker && u.ticketMaker !== "full" && <span className="chip">ticket-maker {u.ticketMaker === "off" ? "off" : "suggestions only"}</span>}
        {u?.agents != null && (
          <span className="chip">
            {u.agents} worker{u.agents === 1 ? "" : "s"}
          </span>
        )}
      </div>
      <NowLine activity={a.now} clock={now} />
      {u ? (
        <>
          <Bar label="5-hour" pct={u.fiveHour} reset={resetLabel(u.fiveHourReset)} />
          <Bar label="Weekly" pct={u.weekly} reset={resetLabel(u.weeklyReset, true)} />
        </>
      ) : (
        <p className="muted small">{a.machines ? "No usage report yet." : "No usage beacon yet."}</p>
      )}
      <div className="muted small">
        {a.lastSeen ? `Seen ${ago(now - a.lastSeen)}` : "Never heard from"}
        {u?.lastWindow && ` · last 5h window ${u.lastWindow.used}%${u.lastWindow.idleMinutes ? `, ${u.lastWindow.idleMinutes}m idle with work ready` : ""}`}
        {stale && u?.at && ` · usage ${ago(now - u.at)}`}
      </div>
    </article>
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
        {activity.ref && <span className="chip">{activity.ref}</span>}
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
      {open && (
        <ol className="now-steps">
          {activity.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      )}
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

const LANES: { key: string; title: string; hint: string; states: Ticket["state"][] }[] = [
  { key: "todo", title: "Not started", hint: "ready, nobody on it yet", states: ["queued"] },
  { key: "dev", title: "In dev", hint: "an agent is building it", states: ["working"] },
  { key: "accept", title: "Acceptance", hint: "waiting on the PR", states: ["review blocked", "in review", "review passed"] },
];

function Tickets({ project, tickets, prs, merges, now }: { project: string; tickets: Ticket[]; prs: ProjectState["prs"]; merges: ProjectState["merges"]; now: number }) {
  // open PRs no in-flight ticket points at (plans, tooling, hand-made PRs) still wait for acceptance
  const linked = new Set(tickets.flatMap((t) => (t.pr ? [t.pr.number] : [])));
  const loose = prs.filter((p) => !linked.has(p.number));
  return (
    <div className="lanes">
      {LANES.map((lane) => {
        const items = tickets
          .filter((t) => lane.states.includes(t.state))
          .sort((a, b) => lane.states.indexOf(a.state) - lane.states.indexOf(b.state));
        return (
          <div key={lane.key} className={`lane lane-${lane.key}`}>
            <h3 className="lane-head">
              {lane.title} <span className="count">{items.length + (lane.key === "accept" ? loose.length : 0)}</span>
              <span className="lane-hint">{lane.hint}</span>
            </h3>
            {items.length === 0 && (lane.key !== "accept" || loose.length === 0) ? (
              <p className="calm small">Empty.</p>
            ) : (
              <ul className="list tickets-list">
                {items.map((t) => (
                  <TicketRow key={t.number} t={t} showState={lane.key === "accept"} />
                ))}
                {lane.key === "accept" &&
                  loose.map((p) => (
                    <li key={`pr${p.number}`} className="ticket">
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
                    </li>
                  ))}
              </ul>
            )}
          </div>
        );
      })}
      <WhatsNew project={project} now={now} mergedCount={merges.length} />
    </div>
  );
}

function TicketRow({ t, showState }: { t: Ticket; showState: boolean }) {
  return (
    <li className="ticket">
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
    </li>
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
            {shown(questions).map((d) => (
              <DecisionCard key={d.number} project={project} d={d} />
            ))}
          </ul>
        </>
      )}
      {suggestions.length > 0 && (
        <>
          <h3 className="sub">From Discord</h3>
          <ul className="list sugg-list">
            {shown(suggestions).map((d) => (
              <DecisionCard key={d.number} project={project} d={d} />
            ))}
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

/** a question with its decision block: Yes accepts the recommendation, each option is one button, Something else is free text */
function BlockCard({ project, d, block }: { project: string; d: DecisionItem; block: DecisionBlock }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const send = async (key: string, body: { option?: number; text?: string; expect?: string }) => {
    setBusy(key);
    setError(null);
    try {
      await postJson(`/api/projects/${encodeURIComponent(project)}/decisions/${d.number}`, { verdict: "approve", ...body });
    } catch (e) {
      if (e instanceof LoginRequired) location.reload();
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };
  return (
    <li className="sugg">
      <p className="dec-question">{block.question}</p>
      {block.context && <p className="dec-context">{block.context}</p>}
      <p className="dec-rec">
        <span className="dec-label">Recommended: </span>
        {block.recommended}
      </p>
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
            {busy === "other" ? "Sending…" : "Answer"}
          </button>
          <button type="button" className="btn ghost" onClick={() => { setText(""); setWriting(false); }} disabled={busy !== null}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="sugg-actions">
          <button className="btn approve" onClick={() => void send("yes", { expect: block.recommended })} disabled={busy !== null}>
            {busy === "yes" ? "Sending…" : "✓ Yes"}
          </button>
          {block.options.map((o, i) => (
            <button key={i} className="btn approve" onClick={() => void send(`option-${i}`, { option: i, expect: o })} disabled={busy !== null}>
              {busy === `option-${i}` ? "Sending…" : o}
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
    </li>
  );
}

/** a question whose hand-off block is not written yet: its title and the ticket, nothing to answer */
function RewritingCard({ d }: { d: DecisionItem }) {
  return (
    <li className="sugg">
      <p className="muted">Being rewritten as a decision.</p>
      <ItemMeta d={d} />
    </li>
  );
}

/** a Discord report waiting for a member's approval (or a decline) */
function SuggestionCard({ project, d }: { project: string; d: DecisionItem }) {
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [writing, setWriting] = useState<"approve" | "deny" | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const waiting = waitingFor(d.waitingSince);
  const send = async (verdict: "approve" | "deny") => {
    setBusy(verdict);
    setError(null);
    try {
      await postJson(`/api/projects/${encodeURIComponent(project)}/decisions/${d.number}`, { verdict, text: writing && text.trim() ? text.trim() : undefined });
    } catch (e) {
      if (e instanceof LoginRequired) location.reload();
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  };
  return (
    <li className="sugg">
      <blockquote className="sugg-quote">“{d.quote || d.title}”</blockquote>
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
            {busy ? "Sending…" : writing === "deny" ? "Decline" : "Approve"}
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
            {busy === "approve" ? "Approving…" : "✓ Approve"}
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
    </li>
  );
}

function Stream({ messages, empty }: { messages: ChannelMessage[]; empty?: string }) {
  if (messages.length === 0) return <p className="calm">{empty ?? "Quiet. Nothing on the channel in the last 24h but heartbeats."}</p>;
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

/** an account's ticket limits: inputs and Save on every row for any studio member, read-only for anyone else */
function Limits({ handle, limits, editable, busy, disabled, onSave }: {
  handle: string;
  limits: AccountLimits;
  editable: boolean;
  busy: boolean;
  disabled: boolean;
  onSave: (l: LimitsUpdate) => void;
}) {
  const str = (n: number | null) => (n === null ? "" : String(n));
  const [five, setFive] = useState(str(limits.fiveHour));
  const [week, setWeek] = useState(str(limits.weekly));
  const [workers, setWorkers] = useState(str(limits.maxWorkers ?? null));
  useEffect(() => {
    setFive(str(limits.fiveHour));
    setWeek(str(limits.weekly));
    setWorkers(str(limits.maxWorkers ?? null));
  }, [limits.fiveHour, limits.weekly, limits.maxWorkers]);
  if (!editable)
    return (
      <span className="limits muted small">
        Stops at 5h {limits.fiveHour ?? "?"}% · weekly {limits.weekly ?? "?"}% · up to {limits.maxWorkers ?? "?"} workers
      </span>
    );
  const parse = (s: string) => (s.trim() === "" ? null : Number(s));
  const valid = (n: number | null) => n !== null && Number.isInteger(n) && n >= 1 && n <= 100;
  const next = { fiveHour: parse(five), weekly: parse(week), maxWorkers: parse(workers) };
  const okWorkers = next.maxWorkers !== null && Number.isInteger(next.maxWorkers) && next.maxWorkers >= 1 && next.maxWorkers <= 6;
  const ok = valid(next.fiveHour) && valid(next.weekly) && okWorkers;
  const changed = next.fiveHour !== limits.fiveHour || next.weekly !== limits.weekly || next.maxWorkers !== (limits.maxWorkers ?? null);
  return (
    <form
      className="limits"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && changed) onSave(next);
      }}
    >
      <label>
        5h %
        <input type="number" min={1} max={100} step={1} value={five} required onChange={(e) => setFive(e.target.value)} aria-label={`${handle} 5-hour ticket limit, percent used`} />
      </label>
      <label>
        Weekly %
        <input type="number" min={1} max={100} step={1} value={week} required onChange={(e) => setWeek(e.target.value)} aria-label={`${handle} weekly ticket limit, percent used`} />
      </label>
      <label>
        Max workers
        <input type="number" min={1} max={6} step={1} value={workers} required onChange={(e) => setWorkers(e.target.value)} aria-label={`${handle} max workers at once`} />
      </label>
      <button className="btn" type="submit" disabled={disabled || !ok || !changed}>
        {busy ? "Saving…" : "Save"}
      </button>
      <span className="muted small limits-hint">
        Max workers: the most this machine runs at once (fewer when the 5-hour window is going too fast). Stops: at this % used the account starts no new work and the triagemaster role passes on; 100% always stops. In the last 24 hours before the account's weekly reset the weekly stop is ignored, so leftover credits get used (the hive config's resetSpendHours).
      </span>
    </form>
  );
}

/** the hive's release pin and auto-upgrade (#379): machines move to the pinned release on their own */
export function HiveRelease({ hive, editable, busy, disabled, onSave }: {
  hive: NonNullable<StudioState["hive"]>;
  editable: boolean;
  busy: boolean;
  disabled: boolean;
  onSave: (u: { release?: string; autoUpgrade?: boolean; absentHours?: number }) => void;
}) {
  const [release, setRelease] = useState(hive.release);
  useEffect(() => setRelease(hive.release), [hive.release]);
  const ok = RELEASE_RE.test(release.trim());
  const [absent, setAbsent] = useState(String(hive.absentHours));
  useEffect(() => setAbsent(String(hive.absentHours)), [hive.absentHours]);
  const absentN = Number(absent.trim());
  const absentOk = /^\d+$/.test(absent.trim()) && absentN >= 1 && absentN <= MAX_ABSENT_HOURS;
  if (!editable)
    return (
      <p className="small">
        Release <b>{hive.release}</b> · auto-upgrade {hive.autoUpgrade ? "on" : "off"} · absent after <b>{hive.absentHours}</b> h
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
          <span className="setting-label">Release</span>
          <input type="text" value={release} onChange={(e) => setRelease(e.target.value)} aria-label="Hive release tag" spellCheck={false} />
          <button className="btn" type="submit" disabled={disabled || !ok || release.trim() === hive.release}>
            {busy ? "Saving…" : "Save"}
          </button>
        </label>
        <span className="muted small setting-hint">The claude-hive release every machine runs, e.g. v2.0.0. Machines move to it within a few minutes.</span>
      </form>
      <div className="setting">
        <div className="setting-row">
          <span className="setting-label">Auto-upgrade</span>
          <label className="switch">
            <input type="checkbox" role="switch" checked={hive.autoUpgrade} disabled={disabled} onChange={(e) => onSave({ autoUpgrade: e.target.checked })} aria-label="Auto-upgrade" />
            <span className="slider" />
            <span className="switch-label">{hive.autoUpgrade ? "On" : "Off"}</span>
          </label>
        </div>
        <span className="muted small setting-hint">On: machines follow the release above. Off: they stay where they are.</span>
      </div>
      <form
        className="setting"
        onSubmit={(e) => {
          e.preventDefault();
          if (absentOk && absentN !== hive.absentHours) onSave({ absentHours: absentN });
        }}
      >
        <label>
          <span className="setting-label">Absent after (hours)</span>
          <input type="number" min={1} max={MAX_ABSENT_HOURS} step={1} value={absent} onChange={(e) => setAbsent(e.target.value)} aria-label="Hours without a machine report before an account is absent" />
          <button className="btn" type="submit" disabled={disabled || !absentOk || absentN === hive.absentHours}>
            {busy ? "Saving…" : "Save"}
          </button>
        </label>
        <span className="muted small setting-hint">
          An account with no machine report for this long, for any reason, counts as absent: the triagemaster takes back every ticket it holds and hands them to the others, who continue from its branch or PR. Default {DEFAULT_ABSENT_HOURS} h. A paused account hands its own tickets over first.
        </span>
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
              <span className="setting-label">{label}</span>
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
            <span className="muted small setting-hint">{hint}</span>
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
  { mode: "full", label: "Full", hint: "Files its own ideas and bug hunts, plus everything people report." },
  {
    mode: "suggestions",
    label: "Suggestions only",
    hint: "Files only what people report; public reports need an approval. Reviewer-found bugs go to Decisions and are filed once approved.",
  },
  { mode: "off", label: "Off", hint: "Files nothing; the hive works the tickets already there." },
];

function Studio({ login }: { login: string }) {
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
  const locked = (!state.repo && !state.hive) || busy !== null;
  const hiveProject = (repo: string) => state.hive?.projects.find((x) => x.repo.toLowerCase() === repo.toLowerCase()) ?? null;
  // the hub works out the holder per game; name the games when they differ
  const tmGames = (handle: string) => (state.triagemasters ?? []).filter((t) => t.handle === handle).map((t) => t.name);
  const tmSplit = new Set((state.triagemasters ?? []).map((t) => t.handle)).size > 1;
  const problems = [!connected && "Reconnecting to the hub…", error, !state.source.ok && `Studio repo: ${state.source.error}`].filter(Boolean);

  return (
    <main className="grid studio">
      {problems.length > 0 && (
        <div className="banner" role="status">
          {problems.join(" · ")}
        </div>
      )}
      <section className="panel map">
        <h2>Studio roadmap</h2>
        <StudioMap state={state} />
      </section>
      <section className="panel">
        <h2>Hive members</h2>
        <p className="muted small">
          In: the account's Claude works on its own. Out: it finishes or hands back what it holds, starts nothing new, and gets no work.
          The order is the triagemaster queue: the highest account that is in holds the role. Drag or use the arrows.
          {state.rosterFrom === "projects" && " Roster read from the game repos until the studio repo has accounts."}
        </p>
        <ol className="list members">
          {state.accounts.map((a, i) => (
            <li
              key={a.handle}
              className={a.active ? "member" : "member out"}
              draggable={!locked}
              onDragStart={(e) => e.dataTransfer.setData("text/plain", String(i))}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                reorder(Number(e.dataTransfer.getData("text/plain")), i);
              }}
            >
              <span className="rank">{i + 1}</span>
              <img src={`https://github.com/${a.handle}.png?size=48`} alt="" />
              <span className="member-name">
                <b>{a.displayName}</b>
                {a.displayName !== a.handle && <span className="muted"> @{a.handle}</span>}
                {tmGames(a.handle).length > 0 && (
                  <span className="chip honey tm-chip">Triagemaster{tmSplit ? ` · ${tmGames(a.handle).join(", ")}` : ""}</span>
                )}
              </span>
              <span className="arrows">
                <button className="icon" disabled={locked || i === 0} onClick={() => reorder(i, i - 1)} aria-label={`Move ${a.displayName} up`}>
                  ↑
                </button>
                <button className="icon" disabled={locked || i === state.accounts.length - 1} onClick={() => reorder(i, i + 1)} aria-label={`Move ${a.displayName} down`}>
                  ↓
                </button>
              </span>
              <label className={busy === `a:${a.handle}` ? "switch busy" : "switch"}>
                <input
                  type="checkbox"
                  role="switch"
                  checked={a.active}
                  disabled={locked}
                  onChange={(e) => void toggle(a.handle, e.target.checked)}
                  aria-label={`${a.displayName} in the hive`}
                />
                <span className="slider" />
                <span className="switch-label">{a.active ? "In" : "Out"}</span>
              </label>
              <Limits
                handle={a.handle}
                limits={a.limits ?? NO_LIMITS}
                editable={(!!state.repo || !!state.hive) && canEdit}
                busy={busy === `l:${a.handle}`}
                disabled={locked}
                onSave={(limits) => void run(`l:${a.handle}`, () => putJson<StudioState>(`/api/studio/accounts/${encodeURIComponent(a.handle)}/limits`, limits))}
              />
              <NowLine activity={a.now} clock={now} />
            </li>
          ))}
        </ol>
      </section>
      <section className="panel">
        <h2>Hive settings</h2>
        <p className="muted small">
          For the whole hive. Each person's 5-hour and weekly stops are on their row above.{!canEdit && " Only hive members can change these."}
        </p>
        {state.hive ? (
          <HiveRelease
            hive={state.hive}
            editable={canEdit}
            busy={busy === "hive"}
            disabled={busy !== null}
            onSave={(update) => void run("hive", () => putJson<StudioState>("/api/studio/hive", update))}
          />
        ) : (
          <p className="muted small">The site shows no hive yet: its settings appear once its config repo is read.</p>
        )}
      </section>
      {state.hive && (
        <section className="panel">
          <h2>Models</h2>
          <p className="muted small">
            The model each job runs on: every pass or answer of that job uses the model chosen here, from its next start. The default shows beside each choice.
            {!canEdit && " Only hive members can change these."}
          </p>
          <HiveModels
            models={state.hive.models}
            editable={canEdit}
            disabled={busy !== null}
            onSave={(job, change) => void run("hive", () => putJson<StudioState>("/api/studio/hive", { models: { [job]: change } }))}
          />
        </section>
      )}
      <section className="panel">
        <h2>Ticket-maker</h2>
        <p className="muted small">
          What each game's hive may turn into tickets.{!canEdit && " Only studio members can change these."}
        </p>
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
                    disabled={locked || (!state.repo && !state.hive) || !canEdit || busy === `tmaker:${g.repo}`}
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
      <section className="panel">
        <h2>Project priority</h2>
        <p className="muted small">
          Workers take tickets from the top project first, then by critical, high, medium, low. Drag or use the arrows.
          {state.hive && " Paused: triage only, no new work; reviewed PRs still merge."}
        </p>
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
                  <label className={busy === `p:${p.repo}` ? "switch busy" : "switch"}>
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
                <button
                  className="icon"
                  disabled={locked || i === state.stack.length - 1}
                  onClick={() => move(i, i + 1)}
                  aria-label={`Move ${p.name} down`}
                >
                  ↓
                </button>
              </span>
            </li>
          ))}
        </ol>
        {state.hive && canEdit && <AddProject disabled={busy !== null} busy={busy === "add-project"} onAdd={(repo) => run("add-project", () => sendJson<StudioState>("POST", "/api/studio/projects", { repo }))} />}
      </section>
      <StudioBusiness state={state} />
      <StudioWhatsNew />
      <section className="panel">
        <h2>
          Activity <span className="muted small">last 7 days</span>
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

const prClass: Record<ProjectState["prs"][number]["state"], string> = {
  "review blocked": "chip bad",
  "review passed": "chip good",
  "awaiting review": "chip",
};

function StudioBusiness({ state }: { state: StudioState }) {
  return (
    <section className="panel business">
      <h2>
        Studio business <span className="count">{state.issues.length}</span>
      </h2>
      {state.issues.length === 0 ? (
        <p className="calm">No open business tasks{state.repo ? ` in ${state.repo}` : ""}.</p>
      ) : (
        <ul className="list">
          {state.issues.map((i) => (
            <li key={i.number}>
              <a href={i.url} target="_blank" rel="noreferrer" className="num">
                #{i.number}
              </a>{" "}
              {i.title} {i.labels.length > 0 && <span className="muted small">{i.labels.join(", ")}</span>}
            </li>
          ))}
        </ul>
      )}
      {state.docs.length > 0 && (
        <>
          <h3 className="sub">Docs</h3>
          <ul className="list">
            {state.docs.map((d) => (
              <li key={d.path}>
                <a href={d.url} target="_blank" rel="noreferrer">
                  {d.path}
                </a>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** The one health light (issue #180): a dot, plus one plain line when it is not green; tap for the reasons. The tab's scope: a project, or the whole hive on Studio. */
function HealthLight({ scope }: { scope: string }) {
  const [health, setHealth] = useState<Health | null>(null);
  const [open, setOpen] = useState(false);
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
      <button className="health-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label={`Hive health: ${word}${health.line ? `. ${health.line}` : ""}`} title={health.line ?? "Healthy"}>
        <span className="health-dot" />
        {health.line && <span className="health-line">{health.line}</span>}
      </button>
      {open && (
        <div className="health-pop" role="status">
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
        </div>
      )}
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
  const games = state.progress;
  if (games.length === 0 && state.epics.length === 0) return <p className="calm">No projects yet.</p>;
  return (
    <>
      <h3 className="sub">Games</h3>
      <div className="comb comb-games">
        {games.map((g) => (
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
      <h3 className="sub">The studio</h3>
      <EpicTree
        epics={state.epics}
        gates={state.gates ?? []}
        repo={state.repo ?? "the studio repo"}
        scope="studio"
        empty={
          <>
            No studio goals yet. The studio’s own roadmap (first revenue, better Claude plans, a launch) lives here: open an issue in {state.repo ?? "the studio repo"}{" "}
            per goal, label it <code>epic</code>, give it sub-issues for the steps, and add <code>Depends on: #N</code> where one goal unlocks another.
          </>
        }
      />
    </>
  );
}
