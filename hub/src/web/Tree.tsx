import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Epic, EpicDetail, EpicTicket, Gate } from "../shared/types";
import { getJson } from "./api";
import { layoutGraph, splitLinked, type TreeItem } from "./tree-layout";

export type CellState = "done" | "active" | "underway" | "planned" | "ready" | "locked";

/** one hex: fills with honey from the bottom by `percent` */
export function Cell({
  percent, label, sub, href, onClick, state, glyph, big,
}: {
  percent: number; label: string; sub: string; href?: string; onClick?: () => void; state: CellState; glyph?: string; big?: boolean;
}) {
  const shown = glyph ?? (state === "done" ? "✓" : state === "locked" ? "🔒" : `${percent}%`);
  const inner = (
    <>
      <span className="cell-hex" style={{ "--fill": `${percent}%` } as CSSProperties}>
        <span className="cell-pct">{shown}</span>
      </span>
      <span className="cell-label">{label}</span>
      <span className="cell-sub">{sub}</span>
    </>
  );
  const cls = `cell cell-${state}${big ? " cell-big" : ""}`;
  const title = `${label}: ${sub}`;
  if (onClick)
    return (
      <button type="button" className={cls} onClick={onClick} title={title}>
        {inner}
      </button>
    );
  return href ? (
    <a className={cls} href={href} {...(href.startsWith("#") ? {} : { target: "_blank", rel: "noreferrer" })} title={title}>
      {inner}
    </a>
  ) : (
    <div className={cls} title={title}>
      {inner}
    </div>
  );
}

interface Node extends TreeItem {
  done: boolean;
  el: ReactNode;
}

/**
 * Tiers top to bottom: the top row waits on nothing, each row below unlocks once the rows above it are done.
 * Lines run from a prerequisite down to what it unlocks; hovering a node lights up its own lines.
 */
function DepTree({ nodes, className, freeLabel }: { nodes: Node[]; className?: string; freeLabel: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [paths, setPaths] = useState<{ key: string; d: string; from: number; to: number; done: boolean }[]>([]);
  const [hot, setHot] = useState<number | null>(null);
  const { linked, free } = splitLinked(nodes);
  const graph = layoutGraph(linked);
  const sig = `${nodes.map((n) => `${n.id}:${n.deps.join(",")}`).join(";")}`;

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const draw = () => {
      const base = el.getBoundingClientRect();
      const sx = el.scrollLeft;
      const box_ = (sel: string) => el.querySelector<HTMLElement>(sel)?.getBoundingClientRect();
      const x = (r: DOMRect) => r.left + r.width / 2 - base.left + sx;
      const y = (v: number) => v - base.top;
      const curve = (x1: number, y1: number, x2: number, y2: number) => {
        const dy = Math.max(18, (y2 - y1) / 2);
        return `C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
      };
      const done = new Map(nodes.map((n) => [n.id, n.done]));
      setPaths(
        graph.edges.flatMap(({ from, to, via }) => {
          // a line leaves from under the prerequisite's label, runs down through its gap slots, and lands on the top of
          // the hex (or dot) it unlocks
          const a = box_(`[data-node="${from}"]`);
          const b = box_(`[data-node="${to}"] .cell-hex, [data-node="${to}"] .gate-dot`);
          if (!a || !b) return [];
          let cx = x(a);
          let cy = y(a.bottom);
          let d = `M${cx},${cy}`;
          for (const g of via) {
            const r = box_(`[data-gap="${g}"]`);
            if (!r) continue;
            const gx = x(r);
            d += ` ${curve(cx, cy, gx, y(r.top))} L${gx},${y(r.bottom)}`;
            cx = gx;
            cy = y(r.bottom);
          }
          d += ` ${curve(cx, cy, x(b), y(b.top))}`;
          return [{ key: `${from}-${to}`, d, from, to, done: done.get(from) ?? false }];
        }),
      );
    };
    draw();
    // wider than the screen (phones): start with the middle in view
    if (el.scrollWidth > el.clientWidth && el.scrollLeft === 0) el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    const ro = new ResizeObserver(draw);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  return (
    <div className={`tree-wrap ${className ?? ""}`}>
    <div className="tree" ref={box} onMouseLeave={() => setHot(null)}>
      <svg className="tree-edges" aria-hidden="true">
        {paths.map((p) => (
          <path key={p.key} d={p.d} className={`${p.done ? "edge-done" : "edge-open"}${hot !== null && (p.from === hot || p.to === hot) ? " edge-hot" : ""}`} />
        ))}
      </svg>
      {graph.tiers.length > 0 && (
        <div className="tree-rows">
          {graph.tiers.map((tier, t) => (
            <div className="tree-tier tree-row" key={t}>
              {tier.map((slot) =>
                slot.item ? (
                  <div className="tree-node" key={slot.key} data-node={slot.item.id} onMouseEnter={() => setHot(slot.item!.id)} onFocus={() => setHot(slot.item!.id)}>
                    {slot.item.el}
                  </div>
                ) : (
                  <div className="tree-gap" key={slot.key} data-gap={slot.key} aria-hidden="true" />
                ),
              )}
            </div>
          ))}
        </div>
      )}
    </div>
      {free.length > 0 && (
        <div className="tree-free">
          {linked.length > 0 && <h3 className="sub">{freeLabel}</h3>}
          <div className="tree-tier">
            {free.map((n) => (
              <div className="tree-node" key={n.id} data-node={n.id}>
                {n.el}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const epicState = (e: Epic): CellState =>
  e.percent === 100 ? "done" : e.active ? "active" : e.percent > 0 ? "underway" : e.locked ? "locked" : "ready";

const epicSub = (e: Epic) =>
  e.closed ? `#${e.number} · shipped` : e.total ? `#${e.number} · ${e.completed}/${e.total}` : `#${e.number}${e.active ? " · in flight" : ""}`;

/** how a gate is named: "#12", or "owner/repo#12" when it lives in another repo */
export const gateName = (g: Pick<Gate, "repo" | "number">) => `${g.repo ?? ""}#${g.number}`;

function GateNode({ g }: { g: Gate }) {
  return (
    <a className={`gate ${g.done ? "gate-done" : "gate-open"}`} href={g.url} target="_blank" rel="noreferrer" title={`${gateName(g)} ${g.title}: ${g.done ? "done" : "open"}`}>
      <span className="gate-dot">{g.done ? "✓" : ""}</span>
      <span className="gate-label">
        <b>{gateName(g)}</b> {g.title}
      </span>
    </a>
  );
}

export function MapSummary({ percent, parts, total, noun }: { percent: number; parts: { key: string; n: number; label: string }[]; total: number; noun: string }) {
  return (
    <div className="map-summary">
      <div className="map-pct">
        {percent}
        <span>%</span>
      </div>
      <div className="map-detail">
        <div className="map-bar" aria-hidden="true">
          {parts.map((p) => (
            <i key={p.key} className={`seg-${p.key}`} style={{ flexGrow: p.n }} />
          ))}
        </div>
        <div className="map-legend">
          {parts.map((p) => (
            <span key={p.key}>
              <i className={`seg-${p.key}`} /> {p.n} {p.label}
            </span>
          ))}
          <span className="muted">
            of {total} {noun}
          </span>
        </div>
      </div>
    </div>
  );
}

/** the project's (or studio's) epics as a dependency tree; click a hex for that epic's own ticket tree */
export function EpicTree({ epics, gates, repo, scope, empty }: { epics: Epic[]; gates: Gate[]; repo: string; scope: string; empty?: ReactNode }) {
  const [open, setOpen] = useState<number | null>(null);
  if (epics.length === 0)
    return (
      <p className="calm">
        {empty ?? (
          <>
            No epics yet. Label the big pieces of {repo} <code>epic</code> and give them sub-issues; each becomes a hex here that fills as its sub-issues close.
          </>
        )}
      </p>
    );
  const percent = Math.round(epics.reduce((n, e) => n + e.percent, 0) / epics.length);
  const count = (s: CellState[]) => epics.filter((e) => s.includes(epicState(e))).length;
  const parts = [
    { key: "done", n: count(["done"]), label: "done" },
    { key: "underway", n: count(["underway", "active"]), label: "underway" },
    { key: "ready", n: count(["ready"]), label: "ready to start" },
    { key: "locked", n: count(["locked"]), label: "locked" },
  ];
  const plain = gates.filter((g) => !g.repo);
  const gateIds = new Set(plain.map((g) => g.number));
  // a gate in another repo has no number of this repo's own, so it gets a negative id of its own in the tree
  const foreignIds = new Map(gates.filter((g) => g.repo).map((g, n) => [gateName(g).toLowerCase(), -(n + 1)]));
  const nodes: Node[] = [
    ...plain
      .filter((g) => epics.some((e) => e.deps.includes(g.number)))
      .map((g) => ({ id: g.number, deps: [], done: g.done, el: <GateNode g={g} /> })),
    ...gates
      .filter((g) => g.repo && epics.some((e) => (e.foreign ?? []).includes(gateName(g).toLowerCase())))
      .map((g) => ({ id: foreignIds.get(gateName(g).toLowerCase())!, deps: [], done: g.done, el: <GateNode g={g} /> })),
    ...epics.map((e) => ({
      id: e.number,
      deps: [
        ...e.deps.filter((d) => gateIds.has(d) || epics.some((x) => x.number === d)),
        ...(e.foreign ?? []).flatMap((k) => foreignIds.get(k) ?? []),
      ],
      done: e.closed,
      el: <Cell percent={e.percent} label={e.title} sub={epicSub(e)} state={epicState(e)} onClick={() => setOpen(e.number)} />,
    })),
  ];
  const linked = epics.some((e) => e.deps.length > 0 || (e.foreign ?? []).length > 0);
  const ready = epics.filter((e) => epicState(e) === "ready");
  return (
    <>
      <MapSummary percent={percent} parts={parts} total={epics.length} noun="epics" />
      {ready.length > 0 && linked && (
        <p className="tree-next">
          <b>Can start now:</b> {ready.map((e) => e.title).join(" · ")}
        </p>
      )}
      <DepTree nodes={nodes} freeLabel="Not waiting on anything recorded" />
      {!linked && (
        <p className="muted small tree-hint">
          No dependencies recorded yet, so every epic sits on one row. Add a <code>Depends on: #N</code> line to an epic (or <code>owner/repo#N</code> for another repo, or a GitHub “blocked by” link) and it
          moves below what it waits on.
        </p>
      )}
      {open !== null && <EpicDialog scope={scope} n={open} onClose={() => setOpen(null)} />}
    </>
  );
}

const TICKET_GLYPH: Record<EpicTicket["state"], string> = { done: "✓", active: "⚙", ready: "▶", locked: "🔒" };
const TICKET_CELL: Record<EpicTicket["state"], CellState> = { done: "done", active: "active", ready: "ready", locked: "locked" };

/** one epic's sub-issues as a tree, in a modal */
function EpicDialog({ scope, n, onClose }: { scope: string; n: number; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<EpicDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  useEffect(() => {
    let live = true;
    setDetail(null);
    getJson<EpicDetail>(`/api/epics/${encodeURIComponent(scope)}/${n}`)
      .then((d) => live && setDetail(d))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [scope, n]);
  const t = detail?.tickets ?? [];
  const by = (s: EpicTicket["state"]) => t.filter((x) => x.state === s).length;
  return (
    <dialog ref={ref} className="epic-dialog" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current?.close()}>
      <div className="epic-dialog-inner">
        <header className="epic-dialog-head">
          <h2>{detail ? detail.title : `Epic #${n}`}</h2>
          {detail && (
            <a href={detail.url} target="_blank" rel="noreferrer" className="num">
              #{n} on GitHub
            </a>
          )}
          <button className="icon" onClick={() => ref.current?.close()} aria-label="Close">
            ✕
          </button>
        </header>
        {error ? (
          <p className="error">{error}</p>
        ) : !detail ? (
          <p className="muted">Loading the tickets…</p>
        ) : t.length === 0 ? (
          <p className="calm">No sub-issues yet. Break this epic into tickets (GitHub sub-issues) and they show up here as a tree.</p>
        ) : (
          <>
            <MapSummary
              percent={Math.round((by("done") / t.length) * 100)}
              parts={[
                { key: "done", n: by("done"), label: "done" },
                { key: "underway", n: by("active"), label: "in flight" },
                { key: "ready", n: by("ready"), label: "ready" },
                { key: "locked", n: by("locked"), label: "waiting" },
              ]}
              total={t.length}
              noun="tickets"
            />
            <DepTree
              className="tree-tickets"
              freeLabel="Not waiting on another ticket"
              nodes={t.map((x) => ({
                id: x.number,
                deps: x.deps,
                done: x.state === "done",
                el: (
                  <Cell
                    percent={x.state === "done" ? 100 : x.state === "active" ? 50 : 0}
                    label={x.title}
                    sub={[`#${x.number}`, x.priority, x.assignee, x.external.length || (x.foreign ?? []).length ? `waits on ${[...x.external.map((e) => `#${e}`), ...(x.foreign ?? [])].join(", ")}` : null]
                      .filter(Boolean)
                      .join(" · ")}
                    href={x.url}
                    state={TICKET_CELL[x.state]}
                    glyph={TICKET_GLYPH[x.state]}
                  />
                ),
              }))}
            />
            {!t.some((x) => x.deps.length) && (
              <p className="muted small tree-hint">These tickets don’t say what they wait on, so they sit on one row. A <code>Depends on: #N</code> line puts one below another.</p>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
