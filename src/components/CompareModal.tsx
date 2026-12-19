import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { dimensions, formatBytes, formatSavings } from "../lib/presets";
import type { Compression, Format } from "../lib/types";
import { useWorkbench } from "../workbench";
import { CompareSlider, type CompareZoom } from "./CompareSlider";
import { codecName, compressionWith, formatName, modeName, modesFor, QualityRange, TargetSizeInput, withOutputFormat } from "./RuleFields";
import { useI18n, type MessageKey } from "../lib/i18n";
import { Icon } from "./Icon";
import { Select } from "./Select";
import "../styles/compare-modal.css";

const zoomOptions = [["fit", "compare.fit", "0"], [1, "100%", "1"], [2, "200%", "2"]] as const;
const zoomLabel = (name: string, t: (key: MessageKey) => string) => name === "compare.fit" ? t("compare.fit") : name;
const targets = [[300_000, "300KB"], [500_000, "500KB"], [1_000_000, "1MB"]] as const;

function QuickRules() {
  const { rules, selected, setRules, capabilities, busy, planning, storageReadOnly } = useWorkbench();
  const { t } = useI18n();
  const { compression } = rules;
  const formats: Format[] = capabilities?.writeFormats ?? ["jpeg", "png", "webp"];
  const modes = modesFor(rules.format, capabilities);
  const outputFormat = rules.format === "source" ? selected?.format.toLowerCase() : rules.format;
  const qualityFormat = formats.find(format => format === outputFormat);
  const png = outputFormat === "png";
  const quality = compression.kind === "quality"
    ? (qualityFormat && compression.qualityByFormat?.[qualityFormat]) ?? compression.quality : null;
  const locked = busy || planning || storageReadOnly;
  const setCompression = (next: Compression) => setRules({ ...rules, compression: next });

  return <fieldset className="compare-quick-rules" aria-label={t("compare.quickRules")} disabled={locked}>
    <label>{t("compare.format")}
      <Select label={t("inspector.outputFormat")} value={rules.format}
        options={(["source", ...formats] as const).map(format => ({ value: format, label: formatName(format, t) }))}
        onChange={format => setRules(withOutputFormat(rules, format, capabilities))} />
    </label>
    <label>{t("compare.compression")}
      <Select label={t("compare.compressionMode")} value={compression.kind}
        options={modes.map(mode => ({ value: mode, label: png && mode === "quality" ? t("compare.autoLossless") : modeName(mode, t) }))}
        onChange={mode => setCompression(compressionWith(mode, compression))} />
    </label>
    {compression.kind === "target" ? <div className="compare-targets">
      <label>
        <TargetSizeInput bytes={compression.maxBytes} onChange={maxBytes => setCompression({ ...compression, maxBytes })} />
        KB
      </label>
      <div className="compare-target-options pb-segment" role="group" aria-label={t("compare.targetPresets")}>
        {targets.map(([bytes, name]) =>
          <button type="button" className="pb-btn" key={bytes} aria-pressed={compression.maxBytes === bytes}
            onClick={() => setCompression({ ...compression, maxBytes: bytes })}>{name}</button>)}
      </div>
    </div> : compression.kind === "quality" && !png ? <label className="compare-quality">{t("compare.quality")}
      <QualityRange label={t("compare.quality")} value={quality ?? compression.quality}
        onValue={value => {
          const usesOverride = qualityFormat && compression.qualityByFormat?.[qualityFormat] != null;
          setCompression(usesOverride
            ? { ...compression, qualityByFormat: { ...compression.qualityByFormat, [qualityFormat]: value } }
            : { ...compression, quality: value });
        }} />
      <span>{quality}%</span>
    </label> : <span className="compare-lossless">{t("compare.losslessEncoding")}</span>}
  </fieldset>;
}

function outsideDialog(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const bounds = event.currentTarget.getBoundingClientRect();
  return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
}

export function CompareModal() {
  const wb = useWorkbench();
  const { t } = useI18n();
  const { selected, visibleItems, rules, preview, previewFinal, previewLoading, previewError } = wb;
  const [zoom, setZoom] = useState<CompareZoom>("fit");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const downOutside = useRef(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      const target = opener?.isConnected && opener !== document.body ? opener :
        document.querySelector<HTMLElement>(".ins-heading button:not(:disabled)") ?? document.querySelector<HTMLElement>(".wb-grid");
      target?.focus({ preventScroll: true });
    };
  }, []);

  const index = visibleItems.findIndex(item => item.id === selected?.id);
  const estimate = preview?.estimate ?? (selected ? wb.estimates[selected.id] : undefined);
  const actual = previewFinal ? selected : null;
  const projected = selected ? dimensions(selected.width, selected.height, rules) : null;
  const width = actual?.outputWidth ?? estimate?.width ?? projected?.width;
  const height = actual?.outputHeight ?? estimate?.height ?? projected?.height;
  const excluded = !actual && estimate && estimate.predicted !== "write" && estimate.predicted !== "keepOriginal";
  const outputBytes = actual?.outputBytes ?? (excluded ? null : estimate?.estimatedBytes);
  const outFormat = actual?.outputFormat ?? estimate?.outputFormat ?? (rules.format === "source" ? selected?.format : rules.format);
  const normalizedFormat = outFormat?.toLowerCase() as Format | undefined;
  const toFormat = normalizedFormat ? codecName(normalizedFormat) : "–";
  const fromFormat = selected ? codecName(selected.format) : "–";
  const renderBytes = excluded ? t("compare.notSaved") : outputBytes == null ? "–" : formatBytes(outputBytes);
  const sourceSize = selected ? `${selected.width}×${selected.height} · ${formatBytes(selected.bytes)}` : "–";
  const outputSize = width && height ? `${width}×${height} · ${renderBytes}` : renderBytes;
  const delta = selected && outputBytes != null && selected.bytes > 0 ? 100 * (outputBytes - selected.bytes) / selected.bytes : null;
  const saving = delta === null || !selected || outputBytes == null ? "" : delta > 0
    ? t("compare.growth", { pct: Math.round(delta * 10) / 10 }) : t("inspector.saved", { pct: formatSavings(selected.bytes, outputBytes) });
  const keptOriginal = actual?.outcome === "keptOriginal" || estimate?.predicted === "keepOriginal";
  const knownQuality = estimate?.qualityUsed ?? (rules.compression.kind === "quality" ? rules.compression.qualityByFormat?.[normalizedFormat as Format] ?? rules.compression.quality : null);
  const qualityText = keptOriginal ? t("queue.statusKeptOriginal") : (normalizedFormat === "png" || rules.compression.kind === "lossless")
    ? t("inspector.lossless") : knownQuality != null ? t("compare.qualityValue", { n: knownQuality }) : t("compare.qualityPending");
  const resultSummary = `${fromFormat} ${sourceSize} → ${toFormat} ${outputSize} · ${qualityText}`;

  function keyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      wb.closeCompare();
      return;
    }
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing ||
      (event.target instanceof HTMLElement && event.target.closest('input:not([type="range"]), textarea, [role="combobox"], [contenteditable="true"]'))) return;
    const offset = { ArrowLeft: -1, PageUp: -1, ArrowRight: 1, PageDown: 1 }[event.key];
    if (offset && !(event.target instanceof HTMLInputElement)) {
      event.preventDefault();
      const next = visibleItems[index + offset];
      if (next) wb.select(next.id);
      return;
    }
    const choice = zoomOptions.find(([, , key]) => key === event.key);
    if (choice) {
      event.preventDefault();
      setZoom(choice[0]);
    }
  }

  return <dialog ref={dialogRef} className="large-compare" aria-labelledby={titleId} onKeyDown={keyDown}
    onCancel={e => { e.preventDefault(); wb.closeCompare(); }}
    onPointerDown={e => { downOutside.current = outsideDialog(e); }}
    onClick={e => { if (downOutside.current && outsideDialog(e)) wb.closeCompare(); downOutside.current = false; }}>
    <header className="large-compare-header">
      <div className="compare-file-info">
        <h2 id={titleId} className="sr">{t("compare.title")}</h2>
        <strong title={selected?.displayName}>{selected?.displayName ?? t("compare.noSelection")}</strong>
        <div className="compare-file-dimensions" title={sourceSize + " → " + outputSize}>
          <span>{sourceSize}</span><span aria-hidden="true">→</span><span>{outputSize}</span>
          {saving && <b className={delta !== null && delta > 0 ? "is-growth" : ""}>({saving})</b>}
        </div>
      </div>
      <div className="compare-header-tools">
        <div className="compare-file-nav" role="group" aria-label={t("compare.photoNav")}>
          <button type="button" className="pb-icon-btn" aria-label={t("compare.prev")} title={t("compare.prev")} disabled={index < 1}
            onClick={() => wb.select(visibleItems[index - 1].id)}><Icon name="left" size={16} /></button>
          <span><span className="sr">{t("compare.position")} </span>{index < 0 ? "–" : index + 1} / {visibleItems.length}</span>
          <button type="button" className="pb-icon-btn" aria-label={t("compare.next")} title={t("compare.next")} disabled={index + 1 >= visibleItems.length}
            onClick={() => wb.select(visibleItems[index + 1].id)}><Icon name="right" size={16} /></button>
        </div>
        <div className="compare-zoom pb-segment" role="group" aria-label={t("compare.zoom")}>
          {zoomOptions.map(([value, name, shortcut]) => <button type="button" className="pb-btn" key={name} aria-keyshortcuts={shortcut}
            aria-pressed={value === zoom} title={(value === "fit" ? t("compare.fitTitle") : t("compare.zoomTitle", { zoom: name })) + " (" + shortcut + ")"}
            onClick={() => setZoom(value)}>{zoomLabel(name, t)}</button>)}
        </div>
        <button type="button" className="compare-dismiss pb-icon-btn" onClick={wb.closeCompare} aria-label={t("common.close")} title={t("common.closeEsc")}>
          <Icon name="x" size={16} /></button>
      </div>
    </header>
    <div className="large-compare-stage">
      <CompareSlider key={selected?.id} selected={selected} preview={preview} final={previewFinal} loading={previewLoading}
        error={previewError} zoom={zoom} onZoomChange={setZoom} geometry={rules}
        expectedSize={width && height ? { width, height } : null} />
    </div>
    <footer className="large-compare-footer">
      <QuickRules />
      <div className="compare-result-summary" title={resultSummary}>{resultSummary}</div>
    </footer>
  </dialog>;
}
