import {
  useEffect, useId, useLayoutEffect, useRef, useState,
  type CSSProperties, type KeyboardEvent, type PointerEvent,
} from "react";
import type { EstimatePrediction, PreviewResult, QueueItem, Rules } from "../lib/types";
import { useI18n, type MessageKey } from "../lib/i18n";
import "../styles/compare-slider.css";

export type CompareZoom = "fit" | 1 | 2;

type CompareProps = {
  selected: QueueItem | null;
  preview: PreviewResult | null;
  loading: boolean;
  final: boolean;
  error: string | null;
  zoom: CompareZoom;
  onZoomChange: (value: CompareZoom) => void;
  geometry?: Pick<Rules, "resize" | "preventUpscale">;
  /** Expected output pixel size; sizes the stage while only the small thumbnail is available. */
  expectedSize?: { width: number; height: number } | null;
};

type Point = { x: number; y: number };
const center: Point = { x: 0, y: 0 };
const noOutput: Partial<Record<EstimatePrediction, MessageKey>> = {
  skipGrowth: "compare.noOutputSkipGrowth",
  targetUnmet: "compare.noOutputTargetUnmet",
  holdCrop: "compare.noOutputHoldCrop",
  needFormat: "compare.noOutputNeedFormat",
};

function sizeOf(value: { width?: number | null; height?: number | null } | null | undefined) {
  return value?.width && value.height && value.width > 0 && value.height > 0 ? { width: value.width, height: value.height } : null;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function CompareSlider({ selected, preview, loading, final, error, zoom, onZoomChange, geometry, expectedSize }: CompareProps) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; origin: Point; offset: Point } | null>(null);
  // Measured once per drag: reading the layout for every pointer event forces a reflow.
  const dividerBounds = useRef<DOMRect | null>(null);
  const panHelp = useId();
  const [view, setView] = useState({ width: 0, height: 0 });
  const [split, setSplit] = useState(50);
  const [pan, setPan] = useState(center);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const lastPair = useRef<{ id: string; preview: PreviewResult; geometry: CompareProps["geometry"] } | null>(null);
  const prediction = preview?.estimate?.predicted;
  const predictionKey = !final && prediction ? noOutput[prediction] : undefined;
  const predictionError = predictionKey ? t(predictionKey) : undefined;
  const previous = !error && !predictionError && (loading || !preview) && lastPair.current?.id === selected?.id ? lastPair.current : null;
  const shown = previous?.preview ?? preview;
  const shownGeometry = previous ? previous.geometry : geometry;
  const before = shown?.before ?? selected?.thumb;
  const after = !error && !predictionError ? shown?.after : null;
  const brokenImage = failedUrl && (failedUrl === before?.url || failedUrl === after?.url);
  const ready = Boolean(before && after && !brokenImage);
  // Until the preview arrives only the queue thumbnail (about 100px) exists. Size the stage from the expected output
  // (or the source) so the placeholder fills the same box as the final image instead of showing at stamp size.
  const placeholder = Boolean(before && !after && !shown?.before);
  const reference = after ?? (placeholder ? sizeOf(expectedSize) ?? sizeOf(selected) : null) ?? before;
  const width = Math.max(reference?.width ?? 1, 1);
  const height = Math.max(reference?.height ?? 1, 1);
  const fit = zoom === "fit";
  const scale = fit ? Math.min(1, view.width / width, view.height / height) : zoom;
  const imageWidth = width * scale;
  const imageHeight = height * scale;
  const limitX = Math.max(0, (imageWidth - view.width) / 2);
  const limitY = Math.max(0, (imageHeight - view.height) / 2);
  const canPan = ready && !fit && (limitX > 0 || limitY > 0);
  const x = clamp(pan.x * scale, -limitX, limitX);
  const y = clamp(pan.y * scale, -limitY, limitY);
  const commonStyle: CSSProperties = {
    width: imageWidth, height: imageHeight,
    transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`,
  };
  const sourceStyle: CSSProperties = { ...commonStyle, objectFit: shownGeometry?.resize.kind === "crop" ? "cover" : "contain" };
  if (shownGeometry?.resize.kind === "pad" && shownGeometry.preventUpscale && selected && after && shown?.estimate) {
    // When upscaling is disabled a small original occupies only the center of a padded output.
    const output = shown.estimate;
    const ratio = Math.min(1, output.width / selected.width, output.height / selected.height);
    sourceStyle.paddingInline = Math.max(0, (1 - selected.width * ratio / output.width) * imageWidth / 2);
    sourceStyle.paddingBlock = Math.max(0, (1 - selected.height * ratio / output.height) * imageHeight / 2);
  }

  useLayoutEffect(() => {
    if (selected && preview && !loading && !error && !predictionError && !brokenImage) {
      lastPair.current = { id: selected.id, preview, geometry };
    } else if (!selected || lastPair.current?.id !== selected.id || error || predictionError || brokenImage) {
      lastPair.current = null;
    }
  }, [selected, preview, geometry, loading, error, predictionError, brokenImage]);

  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const measure = () => {
      dividerBounds.current = null;
      const { width, height } = node.getBoundingClientRect();
      setView(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useLayoutEffect(() => {
    drag.current = null;
    setPan(center);
  }, [selected?.id, fit]);

  useEffect(() => {
    const node = viewport.current;
    if (!node || !ready) return;
    function wheel(event: WheelEvent) {
      if (!event.deltaY) return;
      event.preventDefault();
      const next = event.deltaY < 0 ? (zoom === "fit" ? 1 : 2) : (zoom === 2 ? 1 : "fit");
      if (next !== zoom) onZoomChange(next);
    }
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [ready, zoom, onZoomChange]);

  function moveImage(dx: number, dy: number) {
    setPan({ x: clamp(dx, -limitX, limitX) / scale, y: clamp(dy, -limitY, limitY) / scale });
  }
  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (!canPan || event.button !== 0 || !event.isPrimary) return;
    drag.current = { id: event.pointerId, origin: { x: event.clientX, y: event.clientY }, offset: { x, y } };
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function movePan(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    moveImage(active.offset.x + event.clientX - active.origin.x, active.offset.y + event.clientY - active.origin.y);
  }
  function panKey(event: KeyboardEvent<HTMLDivElement>) {
    if (!canPan || event.target !== event.currentTarget) return;
    const step = event.shiftKey ? 120 : 32;
    const direction: Record<string, Point> = {
      ArrowLeft: { x: x + step, y }, ArrowRight: { x: x - step, y },
      ArrowUp: { x, y: y + step }, ArrowDown: { x, y: y - step }, Home: center,
    };
    const target = direction[event.key];
    if (!target) return;
    event.preventDefault();
    moveImage(target.x, target.y);
  }
  function moveDivider(event: PointerEvent<HTMLDivElement>) {
    const bounds = dividerBounds.current ??= viewport.current?.getBoundingClientRect() ?? null;
    if (bounds?.width) setSplit(clamp(Math.round(100 * (event.clientX - bounds.left) / bounds.width), 0, 100));
  }
  function dividerKey(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 10 : 1;
    const next = { ArrowLeft: split - step, ArrowRight: split + step,
      ArrowDown: split - step, ArrowUp: split + step, Home: 0, End: 100 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setSplit(clamp(next, 0, 100));
  }
  // The backend's own note is Korean; it is shown only in Korean, otherwise the translated reason is used.
  const note = t.locale === "ko" ? preview?.estimate?.note : null;
  const message = !selected ? t("compare.selectImage") : error || (loading || previous ? t("compare.generating") :
    predictionError ? (note || predictionError) : brokenImage ? t("compare.imageLoadFailed") :
    !ready ? t("compare.preparing") : "");

  return (
    <div ref={viewport} className="comparison-viewport" data-testid="compare-viewport" data-zoom={zoom}
      data-pannable={canPan} role="group" aria-label={t("compare.viewport")} tabIndex={0}
      aria-describedby={canPan ? panHelp : undefined} onKeyDown={panKey}
      onPointerDown={startPan} onPointerMove={movePan} onLostPointerCapture={() => { drag.current = null; }}>
      {/* Without a result layer there is nothing to split against, so the source fills the whole stage. */}
      {before && <div className="comparison-layer" style={after ? { clipPath: `inset(0 ${100 - split}% 0 0)` } : undefined}>
        <img alt="" draggable={false} data-side="before" src={before.url} style={sourceStyle}
          className={placeholder && !error && !predictionError ? "is-placeholder" : undefined}
          onError={() => setFailedUrl(before.url)} />
      </div>}
      {after && <div className="comparison-layer" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
        <img alt="" draggable={false} data-side="after" src={after.url} style={commonStyle}
          onError={() => setFailedUrl(after.url)} />
      </div>}
      {selected && <>
        <span className="comparison-badge comparison-original">{t("compare.before")}</span>
        <span className="comparison-badge comparison-result">{t(final ? "compare.after" : "compare.afterEstimate")}</span>
      </>}
      {ready && <div className="comparison-divider" style={{ left: split + "%" }} role="slider" tabIndex={0}
        aria-label={t("compare.split")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={split}
        aria-valuetext={t("compare.splitValue", { before: split, after: 100 - split })} onKeyDown={dividerKey}
        onPointerDown={event => {
          if (event.button !== 0 || !event.isPrimary) return;
          event.stopPropagation();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          dividerBounds.current = null;
          moveDivider(event);
        }}
        onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) moveDivider(event); }}>
        <span className="comparison-grip" aria-hidden="true"><svg width="20" height="12" viewBox="0 0 20 12" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 1.5L1.5 6L6 10.5M14 1.5L18.5 6L14 10.5" /></svg></span>
      </div>}
      {canPan && <span className="sr" id={panHelp}>{t("compare.panHelp")}</span>}
      <div className="comparison-notice" role="status">{message && <span>{message}</span>}</div>
    </div>
  );
}
