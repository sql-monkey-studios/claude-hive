// Motion on state changes (#465): one ease and duration for the whole hub, every animation under ~300 ms, and none at
// all when the viewer asks for reduced motion.
import { type ReactNode, useEffect } from "react";
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, useTransform, type Transition } from "motion/react";

export const EASE = [0.32, 0.72, 0, 1] as const;

/** the hub's transition, or an instant one under reduced motion */
export function useT(duration = 0.24): Transition {
  return useReducedMotion() ? { duration: 0 } : { duration: Math.min(duration, 0.3), ease: EASE };
}

/** a number that counts to its new value (from 0 on first show) */
export function Num({ value, suffix = "" }: { value: number; suffix?: string }) {
  const reduce = useReducedMotion();
  const mv = useMotionValue(reduce ? value : 0);
  const text = useTransform(mv, (v) => `${Math.round(v)}${suffix}`);
  useEffect(() => {
    if (reduce) {
      mv.set(value);
      return;
    }
    const c = animate(mv, value, { duration: 0.3, ease: EASE });
    return () => c.stop();
  }, [value, reduce, mv]);
  return <motion.span>{text}</motion.span>;
}

/** content that opens and closes by height instead of snapping */
export function Reveal({ open, children, className, as = "div" }: { open: boolean; children: ReactNode; className?: string; as?: "div" | "ol" }) {
  const t = useT();
  const M = as === "ol" ? motion.ol : motion.div;
  return (
    <AnimatePresence initial={false}>
      {open && (
        <M key="reveal" className={className} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={t} style={{ overflow: "hidden" }}>
          {children}
        </M>
      )}
    </AnimatePresence>
  );
}

/** a list item that pops in, glides when the list changes, and collapses out when it leaves */
export function useItemMotion() {
  const t = useT();
  return {
    layout: "position" as const,
    initial: { opacity: 0, scale: 0.97 },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, height: 0, paddingTop: 0, paddingBottom: 0, marginTop: 0, marginBottom: 0, borderWidth: 0 },
    transition: t,
  };
}
