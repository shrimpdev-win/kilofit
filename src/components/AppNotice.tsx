import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../lib/i18n";
import { useWorkbench } from "../workbench";
import { Icon } from "./Icon";

type Tone = "info" | "warn" | "error";
const SHOW_MS: Record<Tone, number> = { info: 3000, warn: 3000, error: 4500 };
/** Length of pb-notice-out in feedback.css. */
const LEAVE_MS = 180;

const toneIcon = (tone: Tone) => <Icon name={tone === "info" ? "info" : "warn"} size={16} />;

/** Mounted only while a notice shows, so a pointer or focus left on a closed toast cannot hold the next one. */
function Toast({ id, tone, text }: { id: number; tone: Tone; text: string }) {
  const { dismissNotice } = useWorkbench();
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const remaining = useRef(0);
  const paused = hovered || focused;
  // Declared before the countdown: every notice, also a repeated text, starts with its full time.
  useEffect(() => { remaining.current = SHOW_MS[tone]; }, [id, tone]);
  useEffect(() => {
    if (paused) return;
    const started = performance.now();
    const timer = window.setTimeout(() => dismissNotice(id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - started));
    };
  }, [id, tone, paused, dismissNotice]);
  return <div role="alert" className={`app-notice is-${tone}`} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
    {toneIcon(tone)}
    <span>{text}</span>
    <button type="button" className="pb-icon-btn pb-icon-btn--sm" aria-label={t("app.noticeClose")} title={t("common.closeEsc")} onClick={() => dismissNotice(id)}><Icon name="x" size={14} /></button>
  </div>;
}

/** Toast for scan results and failures. It closes by itself; pointer or keyboard focus on it holds the countdown. */
export function AppNotice() {
  const { notice, noticeTone, noticeId } = useWorkbench();
  const last = useRef<{ text: string; tone: Tone } | null>(null);
  // A closed notice is gone for the keyboard and screen readers at once; only its picture fades out.
  const [leaving, setLeaving] = useState<{ text: string; tone: Tone } | null>(null);
  useLayoutEffect(() => {
    if (notice) {
      last.current = { text: notice, tone: noticeTone };
      setLeaving(null);
      return;
    }
    if (!last.current) return;
    setLeaving(last.current);
    last.current = null;
  }, [notice, noticeTone]);
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(null), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);
  if (notice) return <Toast id={noticeId} tone={noticeTone} text={notice} />;
  return leaving && <div aria-hidden="true" className={`app-notice is-${leaving.tone} is-leaving`}>{toneIcon(leaving.tone)}<span>{leaving.text}</span></div>;
}
