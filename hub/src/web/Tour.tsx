// The guided tour (#542). Opt-in: a small offer on the first visit (remembered in localStorage), and "Take the tour" in
// the avatar menu. A spotlight walks TOUR_STEPS, switching tabs as it goes; Next, Back, the arrow keys and Esc. A step
// whose target never shows (no lanes yet, no projects) is skipped, so the tour cannot get stuck.
import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { TOUR_EVENT, TOUR_SEEN_KEY, TOUR_STEPS, TOUR_WAIT_MS, clipRect, placeCard, tourProject, type Rect, type TourStep } from "./tour-logic";

const PAD = 6;

/** a step with no target: its card sits in the middle of the dimmed page */
const CENTER: Rect = { top: 0, left: 0, width: 0, height: 0 };

/** the first element for the target that is on screen (the chat is a docked panel on wide screens, a button on phones) */
function findTarget(id: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${id}"]`)) if (el.getClientRects().length && el.offsetWidth > 0) return el;
  return null;
}

const seen = () => {
  try {
    return localStorage.getItem(TOUR_SEEN_KEY) !== null;
  } catch {
    return true;
  }
};
const markSeen = () => {
  try {
    localStorage.setItem(TOUR_SEEN_KEY, "1");
  } catch {
    /* private mode: the offer just comes back next visit */
  }
};

export function Tour({ projects, active, overviewTab, settingsTab, setActive }: {
  projects: { id: string; decisions?: number }[];
  active: string;
  overviewTab: string;
  settingsTab: string;
  setActive: (tab: string) => void;
}) {
  const [step, setStep] = useState<number | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [offer, setOffer] = useState(false);
  const dir = useRef<1 | -1>(1);

  const go = useCallback((n: number | null, d: 1 | -1 = 1) => {
    dir.current = d;
    setRect(null);
    setStep(n === null || n < 0 || n >= TOUR_STEPS.length ? null : n);
  }, []);
  const finish = useCallback(() => {
    go(null);
    setActive(overviewTab);
  }, [go, setActive, overviewTab]);
  const start = useCallback(() => {
    markSeen();
    setOffer(false);
    go(0);
  }, [go]);

  useEffect(() => {
    window.addEventListener(TOUR_EVENT, start);
    return () => window.removeEventListener(TOUR_EVENT, start);
  }, [start]);

  // the first visit: offer the tour once, quietly
  useEffect(() => {
    const t = setTimeout(() => !seen() && setOffer(true), 1200);
    return () => clearTimeout(t);
  }, []);

  // get to the step's tab, then follow its target on screen; skip the step when the target never shows
  const want = step === null ? null : wantedTab(TOUR_STEPS[step]!, active, projects, overviewTab, settingsTab);
  useEffect(() => {
    if (step === null || want === null) return;
    if (want === undefined) return go(step + dir.current, dir.current);
    if (want !== active) setActive(want);
  }, [step, want, active, setActive, go]);

  useEffect(() => {
    if (step === null || want === undefined) return;
    const s = TOUR_STEPS[step]!;
    if (s.target === null) {
      // wait for the tab switch, then show the card in the middle
      const t = setTimeout(() => setRect(CENTER), 250);
      return () => clearTimeout(t);
    }
    const target = s.target;
    let scrolled = false;
    let waited = 0;
    const t = setInterval(() => {
      const el = findTarget(target);
      if (!el) {
        waited += 150;
        if (waited > TOUR_WAIT_MS) {
          const next = step + dir.current;
          if (next >= TOUR_STEPS.length) finish();
          else go(next, dir.current);
        }
        return;
      }
      if (!scrolled) {
        scrolled = true;
        el.scrollIntoView({ block: el.offsetHeight > window.innerHeight * 0.5 ? "start" : "center", behavior: "smooth" });
      }
      const b = clipRect(el.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      setRect((r) => (r && Math.abs(r.top - b.top) < 1 && Math.abs(r.left - b.left) < 1 && Math.abs(r.width - b.width) < 1 && Math.abs(r.height - b.height) < 1 ? r : b));
    }, 150);
    return () => clearInterval(t);
  }, [step, want, go, finish]);

  useEffect(() => {
    if (step === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") go(null);
      else if (e.key === "ArrowRight") step + 1 >= TOUR_STEPS.length ? finish() : go(step + 1, 1);
      else if (e.key === "ArrowLeft" && step > 0) go(step - 1, -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, go, finish]);

  const s = step === null ? null : TOUR_STEPS[step]!;
  return (
    <>
      <AnimatePresence>
        {offer && step === null && (
          <motion.div key="offer" className="tour-offer" role="status" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }}>
            <span>New here? A short tour of how the hive works.</span>
            <button className="tour-next" onClick={start}>
              Start
            </button>
            <button
              className="icon"
              aria-label="No thanks"
              onClick={() => {
                markSeen();
                setOffer(false);
              }}
            >
              ×
            </button>
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>{s && rect && <Spotlight key="tour" rect={rect} step={step!} s={s} go={go} finish={finish} />}</AnimatePresence>
    </>
  );
}

/** the tab a step needs, or undefined when it cannot be shown (a project step with no projects) */
function wantedTab(s: TourStep, active: string, projects: { id: string; decisions?: number }[], overview: string, settings: string): string | undefined {
  if (s.tab === "overview") return overview;
  if (s.tab === "project") return tourProject(projects) ?? undefined;
  if (s.tab === "settings") return settings;
  // Settings hides the chat; every "any" step shows on the other tabs
  return active === settings ? overview : active;
}

function Spotlight({ rect, step, s, go, finish }: { rect: Rect; step: number; s: TourStep; go: (n: number | null, d?: 1 | -1) => void; finish: () => void }) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const centered = s.target === null;
  const w = Math.min(centered ? 440 : 360, vw - 24);
  const hole = centered ? { top: vh / 2, left: vw / 2, width: 0, height: 0 } : { top: rect.top - PAD, left: rect.left - PAD, width: rect.width + PAD * 2, height: rect.height + PAD * 2 };
  const pos = centered ? { top: Math.max(12, vh / 2 - 140), left: (vw - w) / 2 } : placeCard(hole, vw, vh, w, 250);
  const last = step === TOUR_STEPS.length - 1;
  const next = useRef<HTMLButtonElement>(null);
  useEffect(() => next.current?.focus({ preventScroll: true }), [step]);
  return (
    <motion.div className="tour" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
      <motion.div className={`tour-hole${centered ? " none" : ""}`} initial={false} animate={hole} transition={{ type: "spring", stiffness: 260, damping: 32 }} />
      <motion.div
        key={step}
        className="tour-card"
        role="dialog"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        style={{ ...pos, width: w }}
        initial={{ opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 380, damping: 30 }}
      >
        <div className="tour-head">
          <span className="muted small">
            <span className="tour-chapter">{s.chapter}</span> · {step + 1} of {TOUR_STEPS.length}
          </span>
          <button className="icon" aria-label="End the tour" onClick={() => go(null)}>
            ×
          </button>
        </div>
        <h3 id="tour-title">{s.title}</h3>
        <p id="tour-body">{s.body}</p>
        <div className="tour-foot">
          <span className="tour-dots" aria-hidden>
            {TOUR_STEPS.map((_, i) => (
              <span key={i} className={i === step ? "on" : undefined} />
            ))}
          </span>
          {step > 0 && (
            <button className="link" onClick={() => go(step - 1, -1)}>
              Back
            </button>
          )}
          <button ref={next} className="tour-next" onClick={() => (last ? finish() : go(step + 1, 1))}>
            {last ? "Done" : "Next"}
          </button>
        </div>
      </motion.div>
    </motion.div>
  );
}
