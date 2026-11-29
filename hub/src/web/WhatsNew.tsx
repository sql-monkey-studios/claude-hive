// The What's new panel (issue #178): a range picker, a plain-language headline summary, and the merged PRs with the
// monumental ones pinned first. On a project tab it shows that project; on the studio tab, every project grouped.
import { useEffect, useState } from "react";
import { DEFAULT_RANGE, RANGES, isRange, type NewsItem, type RangeKey, type WhatsNewResult } from "../shared/whatsnew";
import { ago, getJson, useNow } from "./api";

const KEY = "hive.whatsnew.range";
const SHOWN = 8;

function savedRange(): RangeKey {
  try {
    const v = localStorage.getItem(KEY);
    if (isRange(v)) return v;
  } catch {
    /* storage can be blocked; the default is fine */
  }
  return DEFAULT_RANGE;
}

interface StudioNews {
  range: RangeKey;
  projects: { id: string; name: string; result: WhatsNewResult | null; error: string | null }[];
}

function useNews<T>(path: string, refreshKey: unknown): { data: T | null; error: string | null; loading: boolean } {
  const [s, setS] = useState<{ path: string; data: T | null; error: string | null }>({ path: "", data: null, error: null });
  useEffect(() => {
    let live = true;
    getJson<T>(path).then(
      (data) => live && setS({ path, data, error: null }),
      (e) => live && setS((cur) => ({ path, data: cur.path === path ? cur.data : null, error: e instanceof Error ? e.message : String(e) })),
    );
    return () => {
      live = false;
    };
  }, [path, refreshKey]);
  return { data: s.path === path ? s.data : null, error: s.path === path ? s.error : null, loading: s.path !== path };
}

function Picker({ range, onPick }: { range: RangeKey; onPick: (r: RangeKey) => void }) {
  return (
    <div className="news-ranges" role="group" aria-label="Time range">
      {RANGES.map((r) => (
        <button key={r.key} className={`news-range${r.key === range ? " on" : ""}`} aria-pressed={r.key === range} onClick={() => onPick(r.key)}>
          {r.label}
        </button>
      ))}
    </div>
  );
}

function Items({ items, now, epics }: { items: NewsItem[]; now: number; epics: WhatsNewResult["epics"] }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, Math.max(SHOWN, items.filter((i) => i.monumental).length));
  return (
    <>
      {epics.length > 0 && (
        <ul className="list tickets-list news-epics">
          {epics.map((e) => (
            <li key={e.number} className="ticket news-big">
              <div className="ticket-main">
                <a href={e.url} target="_blank" rel="noreferrer" className="num">
                  #{e.number}
                </a>{" "}
                <span className="title">{e.title}</span>
              </div>
              <div className="chips">
                <span className="chip honey">epic done</span>
                <span className="chip good">closed {ago(now - e.closedAt)}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
      <ul className="list tickets-list">
        {shown.map((m) => (
          <li key={m.number} className={`ticket${m.monumental ? " news-big" : ""}`}>
            <div className="ticket-main">
              <a href={m.url} target="_blank" rel="noreferrer" className="num">
                #{m.number}
              </a>{" "}
              <span className="title">{m.title}</span>
            </div>
            <div className="chips">
              {m.monumental && <span className="chip honey">{m.monumental}</span>}
              <span className="chip good">merged {ago(now - m.mergedAt)}</span>
              {m.author && <span className="muted small">{m.author}</span>}
            </div>
          </li>
        ))}
      </ul>
      {items.length > shown.length || (all && items.length > SHOWN) ? (
        <button className="link lane-more" onClick={() => setAll((a) => !a)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      ) : null}
    </>
  );
}

function Result({ r, now, quiet }: { r: WhatsNewResult; now: number; quiet: string }) {
  if (r.items.length === 0 && r.epics.length === 0) return <p className="calm small">{quiet}</p>;
  return (
    <>
      {r.summary && (
        <ul className="news-summary">
          {r.summary.map((b, i) => (
            <li key={i}>{b}</li>
          ))}
        </ul>
      )}
      <Items items={r.items} epics={r.epics} now={now} />
    </>
  );
}

function Head({ range, onPick, count }: { range: RangeKey; onPick: (r: RangeKey) => void; count: number | null }) {
  return (
    <>
      <h3 className="lane-head">
        What's new {count !== null && <span className="count">{count}</span>}
        <span className="lane-hint">merged work, big changes first</span>
      </h3>
      <Picker range={range} onPick={onPick} />
    </>
  );
}

function useRange(): [RangeKey, (r: RangeKey) => void] {
  const [range, setRange] = useState<RangeKey>(savedRange);
  const pick = (r: RangeKey) => {
    setRange(r);
    try {
      localStorage.setItem(KEY, r);
    } catch {
      /* not remembered; still works */
    }
  };
  return [range, pick];
}

const label = (r: RangeKey) => RANGES.find((x) => x.key === r)!.label.toLowerCase();

/** a project's panel. `mergedCount` changes when the normal poll sees a new merge, which re-reads the list. */
export function WhatsNew({ project, now, mergedCount }: { project: string; now: number; mergedCount: number }) {
  const [range, pick] = useRange();
  const { data, error, loading } = useNews<WhatsNewResult>(`/api/projects/${encodeURIComponent(project)}/whatsnew?range=${range}`, mergedCount);
  return (
    <div className="lane lane-done lane-news">
      <Head range={range} onPick={pick} count={data ? data.items.length : null} />
      {data ? (
        <Result r={data} now={now} quiet={`Nothing merged in the ${label(range)}.`} />
      ) : error ? (
        <p className="calm small">Couldn't load what's new ({error}).</p>
      ) : loading ? (
        <p className="calm small">Loading…</p>
      ) : null}
    </div>
  );
}

/** the studio tab's panel: every project, grouped */
export function StudioWhatsNew() {
  const now = useNow();
  const [range, pick] = useRange();
  const { data, error, loading } = useNews<StudioNews>(`/api/studio/whatsnew?range=${range}`, 0);
  return (
    <section className="panel news-studio">
      <div className="lane lane-done lane-news">
        <Head range={range} onPick={pick} count={data ? data.projects.reduce((n, p) => n + (p.result?.items.length ?? 0), 0) : null} />
        {data ? (
          data.projects.map((p) => (
            <div key={p.id} className="news-project">
              <h4 className="news-project-name">{p.name}</h4>
              {p.result ? <Result r={p.result} now={now} quiet={`Nothing merged in the ${label(range)}.`} /> : <p className="calm small">Couldn't load ({p.error}).</p>}
            </div>
          ))
        ) : error ? (
          <p className="calm small">Couldn't load what's new ({error}).</p>
        ) : loading ? (
          <p className="calm small">Loading…</p>
        ) : null}
      </div>
    </section>
  );
}
