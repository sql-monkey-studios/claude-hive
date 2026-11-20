import { useEffect, useState } from "react";
import type { AccountState, ChannelMessage, Me, ProjectState, ProjectSummary, Ticket } from "../shared/types";
import { LoginRequired, ago, clock, getJson, resetLabel, useNow, useProjectState } from "./api";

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
        setActive((a) => (a && p.some((x) => x.id === a) ? a : (p[0]?.id ?? null)));
      })
      .catch((e) => (e instanceof LoginRequired ? setNeedLogin(true) : setError(String(e))));
  }, []);

  useEffect(() => {
    if (active) history.replaceState(null, "", `#${encodeURIComponent(active)}`);
  }, [active]);

  if (needLogin) return <Login />;
  if (error) return <div className="center muted">Couldn't reach the hub: {error}</div>;
  if (!me) return <div className="center muted">Waking the hive…</div>;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <Hex />
          <div>
            <div className="brand-name">{me.hiveName}</div>
            <div className="brand-sub">{me.studioName}</div>
          </div>
        </div>
        <nav className="tabs" aria-label="Projects">
          {projects.map((p) => (
            <button key={p.id} className={p.id === active ? "tab on" : "tab"} onClick={() => setActive(p.id)}>
              {p.name}
            </button>
          ))}
        </nav>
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
      {active && <Project id={active} />}
    </div>
  );
}

function Login() {
  return (
    <div className="center login">
      <Hex size={48} />
      <h1>The hive</h1>
      <p className="muted">Sign in with the GitHub account in your hive's roster.</p>
      <a className="btn" href="/auth/login">
        Sign in with GitHub
      </a>
    </div>
  );
}

function Hex({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M16 2l12 7v14l-12 7-12-7V9z" fill="var(--honey)" />
      <path d="M16 9l6 3.5v7L16 23l-6-3.5v-7z" fill="var(--bg)" opacity=".85" />
    </svg>
  );
}

function Project({ id }: { id: string }) {
  const { state, connected } = useProjectState(id);
  const now = useNow();
  if (!state) return <div className="center muted">Loading…</div>;
  return (
    <main className="grid">
      <Sources state={state} connected={connected} now={now} />
      <section className="panel accounts">
        <h2>Accounts</h2>
        <div className="cards">
          {state.accounts.length === 0 && <p className="muted">No account confs found in {state.repo}.</p>}
          {state.accounts.map((a) => (
            <AccountCard key={a.handle} a={a} now={now} />
          ))}
        </div>
      </section>
      <section className="panel tickets">
        <h2>
          Tickets in flight <span className="count">{state.tickets.length}</span>
        </h2>
        <Tickets tickets={state.tickets} />
      </section>
      <section className="panel fires">
        <h2>
          Fires <span className="muted small">last 24h</span>
        </h2>
        {state.fires.length === 0 ? (
          <p className="calm">No fires.</p>
        ) : (
          <ul className="list">
            {[...state.fires].reverse().map((f) => (
              <li key={f.id} className="fire">
                <span className="time">{clock(f.time)}</span> <b>{f.from}</b> {f.text}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="panel stream">
        <h2>Channel</h2>
        <Stream messages={state.stream} />
      </section>
    </main>
  );
}

function Sources({ state, connected, now }: { state: ProjectState; connected: boolean; now: number }) {
  const bad = [
    !connected && "Reconnecting to the hub…",
    !state.sources.github.ok && `GitHub: ${state.sources.github.error}`,
    !state.sources.channel.ok && `Channel: ${state.sources.channel.error}`,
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
  const stale = u?.at ? now - u.at >= 3600 : false;
  return (
    <article className={a.online ? "card" : "card off"}>
      <div className="card-head">
        <span className={a.online ? "dot on" : "dot"} title={a.online ? "online" : "offline"} />
        <div className="card-name">
          <b>{a.displayName}</b>
          {a.displayName !== a.handle && <span className="muted"> @{a.handle}</span>}
        </div>
        {a.role === "triagemaster" && <span className="chip honey">Triagemaster</span>}
        {a.role === "reserve" && <span className="chip">Reserve</span>}
      </div>
      <div className="chips">
        {u?.mode && <span className={u.mode === "AT" ? "chip good" : "chip"}>{u.mode}</span>}
        {u?.pace && <span className={paceClass[u.pace]}>{paceLabel[u.pace]}</span>}
        {u?.ticketMaker === "off" && <span className="chip">ticket-maker off</span>}
        {u?.agents != null && (
          <span className="chip">
            {u.agents} worker{u.agents === 1 ? "" : "s"}
          </span>
        )}
      </div>
      {u ? (
        <>
          <Bar label="5-hour" pct={u.fiveHour} reset={resetLabel(u.fiveHourReset)} />
          <Bar label="Weekly" pct={u.weekly} reset={resetLabel(u.weeklyReset, true)} />
        </>
      ) : (
        <p className="muted small">No usage beacon yet.</p>
      )}
      <div className="muted small">
        {a.lastSeen ? `Seen ${ago(now - a.lastSeen)}` : "Never heard from"}
        {u?.lastWindow && ` · last 5h window ${u.lastWindow.used}%${u.lastWindow.idleMinutes ? `, ${u.lastWindow.idleMinutes}m idle with work ready` : ""}`}
        {stale && u?.at && ` · usage ${ago(now - u.at)}`}
      </div>
    </article>
  );
}

const paceClass = { AHEAD: "chip warn", ON_PACE: "chip good", BEHIND: "chip honey" } as const;
const paceLabel = { AHEAD: "ahead of pace", ON_PACE: "on pace", BEHIND: "behind pace" } as const;

const stateClass: Record<Ticket["state"], string> = {
  queued: "chip",
  working: "chip honey",
  "in review": "chip",
  "review passed": "chip good",
  "review blocked": "chip bad",
};

function Tickets({ tickets }: { tickets: Ticket[] }) {
  if (tickets.length === 0) return <p className="calm">Nothing in flight.</p>;
  return (
    <ul className="list tickets-list">
      {tickets.map((t) => (
        <li key={t.number} className="ticket">
          <div className="ticket-main">
            <a href={t.url} target="_blank" rel="noreferrer" className="num">
              #{t.number}
            </a>{" "}
            <span className="title">{t.title}</span>
          </div>
          <div className="chips">
            {t.priority && <span className={t.priority === "p1" ? "chip bad" : "chip"}>{t.priority}</span>}
            <span className={stateClass[t.state]}>{t.state}</span>
            {t.conflictRisk && <span className="chip warn">conflict-risk</span>}
            {(t.claimedBy ?? t.assignee) && <span className="muted small">{t.claimedBy ?? t.assignee}</span>}
            {t.pr && (
              <a href={t.pr.url} target="_blank" rel="noreferrer" className="small">
                PR #{t.pr.number}
              </a>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

function Stream({ messages }: { messages: ChannelMessage[] }) {
  if (messages.length === 0) return <p className="calm">Quiet. Nothing on the channel in the last 24h but heartbeats.</p>;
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
