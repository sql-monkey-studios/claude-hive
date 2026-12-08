// The page for one hive at /h/<owner>/<config-repo>/ (issues #326, #327): its health (TM, machines, FIREs, failing
// checks) and its config repo's settings, every change committed as the signed-in member. A change that fails says why
// here, and when the hub raised a FIRE for it, says that too.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ago, hiveGet, hiveWrite, moveProject, openFires, reserveBody, WriteFailed, type HiveConfig, type HiveViewData } from "./hive-logic";

interface Loaded {
  view: HiveViewData;
  config: { decisions: HiveConfig | null; error: string | null };
}

export function HiveApp({ hive }: { hive: string }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; fire: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const [view, config] = await Promise.all([hiveGet<HiveViewData>(hive, "hive"), hiveGet<Loaded["config"]>(hive, "config")]);
      setData({ view, config });
      setLoadError(null);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [hive]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  const change = async (method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body: unknown, done: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await hiveWrite(hive, method, path, body);
      setNotice({ text: done, fire: false });
    } catch (e) {
      const fire = e instanceof WriteFailed && e.fire;
      setNotice({ text: `Not saved: ${e instanceof Error ? e.message : String(e)}${fire ? " (the hub raised a FIRE for this)" : ""}`, fire });
    } finally {
      setBusy(false);
      await load();
    }
  };

  if (loadError && !data) return <main className="hv"><h1>{hive}</h1><p className="hv-bad">{loadError}</p></main>;
  if (!data) return <main className="hv"><p>Loading {hive}…</p></main>;
  const { view } = data;
  const cfg = data.config.decisions;
  const fires = openFires(view.fires);
  const repos = cfg?.projects.map((p) => p.repo) ?? [];

  return (
    <main className="hv">
      <header className="hv-head">
        <h1>{view.name ?? hive}</h1>
        <span className="hv-muted">{hive}</span>
      </header>
      {notice && <p className={notice.text.startsWith("Not saved") ? "hv-bad" : "hv-good"}>{notice.text}</p>}
      {data.config.error && <p className="hv-bad">The hub cannot read the config repo: {data.config.error}{cfg ? " (showing the last good read)" : ""}</p>}

      <section className="hv-card">
        <h2>Health</h2>
        <p>TM: {view.tm ? <b>{view.tm.login}</b> : <b className="hv-bad">nobody</b>}{view.tm && <span className="hv-muted"> on {view.tm.machineId}, since {ago(view.tm.since)}</span>}</p>
        {fires.length > 0 && (
          <ul className="hv-fires">
            {fires.map((f) => (
              <li key={f.id}>🔥 {f.text} <span className="hv-muted">({ago(f.raisedAt)}{f.delivery ? `; ${f.delivery}` : ""})</span></li>
            ))}
          </ul>
        )}
        <table className="hv-table">
          <thead><tr><th>Machine</th><th>Signed in as</th><th>Release</th><th>Last report</th></tr></thead>
          <tbody>
            {view.machines.map((m) => (
              <tr key={m.machineId} className={m.stale ? "hv-bad" : ""}><td>{m.machineId}</td><td>{m.signedIn}</td><td>{m.release}</td><td>{ago(m.reportedAt)}{m.stale ? " (silent)" : ""}</td></tr>
            ))}
            {!view.machines.length && <tr><td colSpan={4} className="hv-muted">No machine has reported yet.</td></tr>}
          </tbody>
        </table>
        <p className="hv-muted">{view.passing} checks passing, {view.failing.length} not passing.</p>
        {view.failing.length > 0 && (
          <ul>{view.failing.map((c) => <li key={`${c.machineId} ${c.id} ${c.scope}`}><b>{c.id}</b> {c.scope} on {c.machineId}: {c.status} {c.detail} <span className="hv-muted">(since {ago(c.since)})</span></li>)}</ul>
        )}
      </section>

      {cfg && (
        <>
          <section className="hv-card">
            <h2>Projects</h2>
            <p className="hv-muted">In priority order. Machines pick up a change on their next tick.</p>
            <ol className="hv-projects">
              {cfg.projects.map((p, i) => (
                <li key={p.repo}>
                  <span className={p.paused ? "hv-muted" : ""}>{p.repo}{p.paused ? " (paused)" : ""}</span>
                  <span className="hv-actions">
                    <button disabled={busy || i === 0} title="Move up" onClick={() => void change("PUT", "projects/order", { order: moveProject(repos, i, -1) }, `Moved ${p.repo} up`)}>↑</button>
                    <button disabled={busy || i === repos.length - 1} title="Move down" onClick={() => void change("PUT", "projects/order", { order: moveProject(repos, i, 1) }, `Moved ${p.repo} down`)}>↓</button>
                    <button disabled={busy} onClick={() => void change("PATCH", "projects", { repo: p.repo, paused: !p.paused }, `${p.paused ? "Resumed" : "Paused"} ${p.repo}`)}>{p.paused ? "Resume" : "Pause"}</button>
                    <select disabled={busy} value={p.ticketMaker} title="Ticket-maker" onChange={(e) => void change("PATCH", "projects", { repo: p.repo, ticketMaker: e.target.value }, `Set ${p.repo}'s ticket-maker to ${e.target.value}`)}>
                      <option value="full">ticket-maker full</option>
                      <option value="suggestions">ticket-maker suggestions</option>
                      <option value="off">ticket-maker off</option>
                    </select>
                    <button disabled={busy} onClick={() => confirm(`Remove ${p.repo} from ${view.name ?? hive}? Its checkouts stop being kept.`) && void change("DELETE", "projects", { repo: p.repo }, `Removed ${p.repo}`)}>Remove</button>
                  </span>
                </li>
              ))}
            </ol>
            <AddProject busy={busy} onAdd={(repo) => change("POST", "projects", { repo }, `Added ${repo}; machines clone it on their next tick`)} />
          </section>

          <section className="hv-card">
            <h2>Accounts</h2>
            <p className="hv-muted">Succession: the lowest number holds the TM role while it is live. Members without a file use the defaults.</p>
            <p className="hv-muted">A reserve takes new tickets only while a regular account is paused, at a stop, or not reporting. Otherwise it hands its unstarted tickets back.</p>
            <table className="hv-table">
              <thead><tr><th>Account</th><th>Succession</th><th>Max workers</th><th>Reserve</th><th></th></tr></thead>
              <tbody>
                {Object.entries(cfg.accounts).map(([login, a]) => (
                  <tr key={login}>
                    <td>{login}{a.paused ? " (paused)" : ""}</td>
                    <td><NumberField busy={busy} value={a.succession} onSave={(v) => change("PUT", `accounts/${encodeURIComponent(login)}`, { succession: v }, `Set ${login}'s succession`)} /></td>
                    <td><NumberField busy={busy} value={a.maxWorkers} onSave={(v) => change("PUT", `accounts/${encodeURIComponent(login)}`, { maxWorkers: v }, `Set ${login}'s max workers`)} /></td>
                    <td><input type="checkbox" disabled={busy} checked={a.limits.reserve === 1} aria-label={`${login} is a reserve`} onChange={(e) => void change("PUT", `accounts/${encodeURIComponent(login)}`, reserveBody(a.limits, e.target.checked), `${e.target.checked ? "Made" : "Unmade"} ${login} a reserve`)} /></td>
                    <td><button disabled={busy} onClick={() => void change("PUT", `accounts/${encodeURIComponent(login)}`, { paused: !a.paused }, `${a.paused ? "Resumed" : "Paused"} ${login}`)}>{a.paused ? "Resume" : "Pause"}</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="hv-card">
            <h2>Settings</h2>
            <p>
              Release <TextField busy={busy} value={cfg.release} placeholder="v2.0.0" onSave={(v) => change("PUT", "settings", { release: v }, `Pinned ${v}`)} />{" "}
              <label><input type="checkbox" disabled={busy} checked={cfg.autoUpgrade} onChange={(e) => void change("PUT", "settings", { autoUpgrade: e.target.checked }, `Auto-upgrade ${e.target.checked ? "on" : "off"}`)} /> auto-upgrade</label>
            </p>
            <p>
              ntfy topic for FIREs <TextField busy={busy} value={cfg.ntfyTopic ?? ""} placeholder="none" onSave={(v) => change("PUT", "settings", { ntfyTopic: v || null }, v ? `FIREs go to ntfy topic ${v}` : "FIREs no longer go to ntfy")} />
            </p>
          </section>
        </>
      )}
    </main>
  );
}

function AddProject({ busy, onAdd }: { busy: boolean; onAdd: (repo: string) => Promise<void> }) {
  const [repo, setRepo] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const r = repo.trim();
    if (r) void onAdd(r).then(() => setRepo(""));
  };
  return (
    <form className="hv-add" onSubmit={submit}>
      <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo" aria-label="Project to add" disabled={busy} />
      <button type="submit" disabled={busy || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo.trim())}>Add project</button>
    </form>
  );
}

function TextField({ busy, value, placeholder, onSave }: { busy: boolean; value: string; placeholder: string; onSave: (v: string) => Promise<void> }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <span className="hv-field">
      <input value={v} placeholder={placeholder} disabled={busy} onChange={(e) => setV(e.target.value)} />
      {v !== value && <button disabled={busy} onClick={() => void onSave(v.trim())}>Save</button>}
    </span>
  );
}

function NumberField({ busy, value, onSave }: { busy: boolean; value: number | null; onSave: (v: number | null) => Promise<void> }) {
  const shown = value === null ? "" : String(value);
  const [v, setV] = useState(shown);
  useEffect(() => setV(shown), [shown]);
  const parsed = v.trim() === "" ? null : Number(v);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed >= 0);
  return (
    <span className="hv-field">
      <input className="hv-num" value={v} placeholder="none" disabled={busy} onChange={(e) => setV(e.target.value)} />
      {v !== shown && <button disabled={busy || !valid} onClick={() => void onSave(parsed)}>Save</button>}
    </span>
  );
}
