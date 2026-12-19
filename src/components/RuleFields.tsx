import { useState, type CSSProperties, type ReactNode } from "react";
import type { Capabilities, Compression, Destination, Format, MetadataPolicy, Resize, Rules } from "../lib/types";
import { validatePreset } from "../lib/presets";
import { koT, useI18n, type MessageKey, type Translate } from "../lib/i18n";
import { Select, type SelectOption } from "./Select";

const codecNames: Record<Format, string> = { jpeg: "JPEG", png: "PNG", webp: "WebP", avif: "AVIF" };
/** Display name of an output format; "source" is translated, codec names stay as they are. */
export const formatName = (format: Rules["format"], t: Translate = koT) => format === "source" ? t("inspector.formatSource") : codecNames[format];
/** Codec display name for a file format string such as "jpeg" (unknown formats are upper-cased). */
export const codecName = (format: string) => codecNames[format.toLowerCase() as Format] ?? format.toUpperCase();
const resizeNames: Record<Resize["kind"], MessageKey> = {
  keep: "inspector.resizeKeep", longEdge: "inspector.resizeLongEdge", width: "inspector.resizeWidth", height: "inspector.resizeHeight",
  fit: "inspector.resizeFit", percent: "inspector.resizePercent", crop: "inspector.resizeCrop", pad: "inspector.resizePad",
};
const modeKeys: Record<Compression["kind"], MessageKey> = { quality: "inspector.quality", target: "inspector.target", lossless: "inspector.lossless" };
export const modeName = (mode: Compression["kind"], t: Translate = koT) => t(modeKeys[mode]);
const metadataNames: Record<MetadataPolicy, MessageKey> = { strip: "inspector.metaStrip", copyright: "inspector.metaCopyright", keep: "inspector.metaKeep" };

const filters: SelectOption<Rules["filter"]>[] = [
  { value: "lanczos3", label: "Lanczos3" }, { value: "catmullRom", label: "CatmullRom" }, { value: "bilinear", label: "Bilinear" },
];

/** Label + control row. An error is rendered right under the row (outside the label, so it does not join the
 * control's accessible name); the control itself should point at it with aria-describedby={errorId}. */
export function Field({ label, children, error, errorId }: { label: string; children: ReactNode; error?: string | null; errorId?: string }) {
  const row = <label className="ins-field"><span>{label}</span>{children}</label>;
  return error ? <>{row}<p className="pb-field-error ins-field-error" id={errorId} role="alert">{error}</p></> : row;
}

export const defaultOutputPattern = "{name}_compressed";

export function validateRunSettings(rules: Rules, destination: Destination, t: Translate) {
  const pattern = destination.replaceSource ? defaultOutputPattern : destination.pattern;
  return validatePreset({ name: t("inspector.currentRules"), shortcut: null, description: "", colorTag: "", rules, pattern }, [], undefined, t);
}

function PositiveInput({ label, value, onValue, min = 1, fractional = false, max }: {
  label: string; value: number; onValue: (value: number) => void; min?: number; fractional?: boolean; max?: number;
}) {
  const [draft, setDraft] = useState<{ text: string; value: number; valid: boolean } | null>(null);
  return <input type="number" aria-label={label} required min={min} max={max} step={fractional ? "any" : 1}
    data-invalid-draft={draft?.value === value && !draft.valid ? "true" : undefined}
    value={draft?.value === value ? draft.text : value || ""} onChange={e => {
      const { value: text, valueAsNumber: next, validity } = e.currentTarget;
      const valid = validity.valid && Number.isFinite(next) && (fractional || Number.isSafeInteger(next));
      setDraft({ text, value: valid ? next : value, valid });
      if (valid) onValue(next);
    }} onKeyDown={e => {
      if (!fractional || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      e.preventDefault();
      setDraft(null);
      onValue(Math.max(min, Math.min(max ?? Infinity, value + (e.key === "ArrowUp" ? 1 : -1))));
    }} onBlur={() => setDraft(null)} />;
}

export function TargetSizeInput({ bytes, onChange }: { bytes: number; onChange: (bytes: number) => void }) {
  const { t } = useI18n();
  return <PositiveInput label={t("inspector.targetKb")} min={0.001} max={Number.MAX_SAFE_INTEGER / 1000}
    fractional value={bytes / 1000} onValue={kb => onChange(Math.round(kb * 1000))} />;
}

/** Range input whose filled part follows the value (Chromium has no fill pseudo-element). */
export function QualityRange({ label, value, onValue }: { label: string; value: number; onValue: (value: number) => void }) {
  return <input aria-label={label} type="range" className="pb-range" min={1} max={100} value={value}
    style={{ "--fill": (value - 1) / 99 } as CSSProperties} onChange={e => onValue(e.currentTarget.valueAsNumber)} />;
}

function resizeWith(kind: Resize["kind"], old: Resize): Resize {
  if (kind === "keep") return { kind };
  if (kind === "percent") return { kind, value: old.kind === "percent" ? old.value : 50 };
  if (kind === "fit" || kind === "crop" || kind === "pad") {
    return { kind, width: "width" in old ? old.width : 1080, height: "height" in old ? old.height : 1080 };
  }
  return { kind, pixels: "pixels" in old ? old.pixels : 1200 };
}

export function compressionWith(kind: Compression["kind"], old: Compression): Compression {
  if (old.kind === kind) return old;
  if (kind === "quality") return { kind, quality: 82 };
  if (kind === "target") return { kind, maxBytes: 500_000, allowShrink: false };
  return { kind };
}

export function modesFor(format: Rules["format"], capabilities: Capabilities | null): Compression["kind"][] {
  if (format !== "source" && capabilities?.modesByFormat[format]) return capabilities.modesByFormat[format];
  if (format === "png") return ["lossless", "target"];
  if (format === "webp") return ["lossless", "target", "quality"];
  return ["quality", "target"];
}
function metadataFor(format: Rules["format"], capabilities: Capabilities | null): MetadataPolicy[] {
  return capabilities?.metadataByFormat[format] ?? ["strip", "copyright", "keep"];
}

export function withOutputFormat(rules: Rules, format: Rules["format"], capabilities: Capabilities | null): Rules {
  const modes = modesFor(format, capabilities);
  const policies = metadataFor(format, capabilities);
  return {
    ...rules, format,
    compression: modes.includes(rules.compression.kind) ? rules.compression : compressionWith(modes[0] ?? "quality", rules.compression),
    metadata: policies.includes(rules.metadata) ? rules.metadata : policies[0] ?? "strip",
  };
}

type RuleFieldsProps = {
  rules: Rules;
  onChange: (rules: Rules) => void;
  capabilities: Capabilities | null;
};

export function RuleFields({ rules, onChange, capabilities }: RuleFieldsProps) {
  const { t } = useI18n();
  const { resize, compression } = rules;
  const formats: Format[] = capabilities?.writeFormats ?? ["jpeg", "png", "webp"];
  const modes = modesFor(rules.format, capabilities);
  const policies = metadataFor(rules.format, capabilities);
  const canShrink = rules.format !== "png" && !["keep", "pad", "crop"].includes(resize.kind);
  const quality = compression.kind === "quality"
    ? (rules.format === "source" ? undefined : compression.qualityByFormat?.[rules.format]) ?? compression.quality
    : undefined;
  const background = "#" + rules.backgroundRgb.map(n => n.toString(16).padStart(2, "0")).join("");
  const change = (patch: Partial<Rules>) => onChange({ ...rules, ...patch });

  function changeResize(kind: Resize["kind"]) {
    const patch: Partial<Rules> = { resize: resizeWith(kind, resize) };
    if (compression.kind === "target" && ["keep", "crop", "pad"].includes(kind)) patch.compression = { ...compression, allowShrink: false };
    change(patch);
  }
  return (
    <div className="rule-sections">
      <fieldset className="ins-group group-card">
        <legend className="pb-overline">{t("inspector.size")}</legend>
        <Field label={t("inspector.resizeBasis")}><Select label={t("inspector.resizeMode")} value={resize.kind} onChange={changeResize}
          options={(Object.keys(resizeNames) as Resize["kind"][]).map(kind => ({ value: kind, label: t(resizeNames[kind]) }))} /></Field>
        {"pixels" in resize && <Field label={t("inspector.length")}><span className="ins-unit"><PositiveInput label={t("inspector.length")} value={resize.pixels}
          onValue={pixels => change({ resize: { ...resize, pixels } })} /><span>px</span></span></Field>}
        {"width" in resize && <div className="ins-field"><span>{t("inspector.size")}</span><div className="ins-dimensions">
          <PositiveInput label={t("inspector.width")} value={resize.width} onValue={width => change({ resize: { ...resize, width } })} />
          <span>×</span><PositiveInput label={t("inspector.height")} value={resize.height} onValue={height => change({ resize: { ...resize, height } })} /><span>px</span>
        </div></div>}
        {resize.kind === "percent" && <Field label={t("inspector.ratio")}><span className="ins-unit"><PositiveInput label={t("inspector.ratio")} min={0.01} fractional value={resize.value}
          onValue={value => change({ resize: { ...resize, value } })} /><span>%</span></span></Field>}
        {resize.kind !== "keep" && <label className="ins-check"><input type="checkbox" checked={rules.preventUpscale} onChange={e => change({ preventUpscale: e.target.checked })} />{t("inspector.preventUpscale")}</label>}
        <details className="ins-advanced"><summary>{t("inspector.advanced")}</summary><Field label={t("inspector.filter")}><Select label={t("inspector.filter")} value={rules.filter}
          options={filters} onChange={filter => change({ filter })} /></Field></details>
      </fieldset>
      <fieldset className="ins-group group-card">
        <legend className="pb-overline">{t("inspector.formatAndSize")}</legend>
        <Field label={t("inspector.outputFormat")}><Select label={t("inspector.outputFormat")} value={rules.format}
          options={(["source", ...formats] as const).map(format => ({ value: format, label: formatName(format, t) }))}
          onChange={format => onChange(withOutputFormat(rules, format, capabilities))} /></Field>
        <div className="ins-field"><span>{t("inspector.sizeLabel")}</span><div className="ins-segment pb-segment" role="group" aria-label={t("inspector.sizeControl")}>
          {modes.map(mode => <button type="button" className="pb-btn" key={mode} title={modeName(mode, t)} aria-pressed={compression.kind === mode} onClick={() => change({ compression: compressionWith(mode, compression) })}>{modeName(mode, t)}</button>)}
        </div></div>
        {compression.kind === "quality" && <Field label={t("inspector.quality")}><span className="ins-quality"><QualityRange label={t("inspector.quality")} value={quality ?? compression.quality}
          onValue={next => {
            const updated = { ...compression, quality: next };
            if (rules.format !== "source" && compression.qualityByFormat) {
              updated.qualityByFormat = { ...compression.qualityByFormat, [rules.format]: next };
            }
            change({ compression: updated });
          }} /><output>{quality}%</output></span></Field>}
        {compression.kind === "target" && <>
          <Field label={t("inspector.perImageMax")}><span className="ins-unit"><TargetSizeInput bytes={compression.maxBytes}
            onChange={maxBytes => change({ compression: { ...compression, maxBytes } })} /><span>KB</span></span></Field>
          {canShrink && <label className="ins-check"><input type="checkbox" checked={compression.allowShrink} onChange={e => change({ compression: { ...compression, allowShrink: e.target.checked } })} />{t("inspector.shrinkIfOver")}</label>}
        </>}
        <label className="ins-check"><input type="checkbox" checked={rules.guardGrowth} onChange={e => change({ guardGrowth: e.target.checked })} />{t("inspector.growthGuard")}</label>
        {(rules.format === "jpeg" || rules.format === "source" || resize.kind === "pad") && <Field label={t("inspector.background")}><span className="ins-color"><input type="color" aria-label={t("inspector.background")} value={background}
          onChange={e => { const hex = e.target.value; change({ backgroundRgb: [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)] }); }} />
          <output className="wb-mono">{background.toUpperCase()}</output></span></Field>}
      </fieldset>
      <fieldset className="ins-group group-card"><legend className="pb-overline">{t("inspector.privacy")}</legend>
        <Field label={t("inspector.metadata")}><Select label={t("inspector.metadata")} value={rules.metadata}
          options={policies.map(policy => ({ value: policy, label: t(metadataNames[policy]) }))} onChange={metadata => change({ metadata })} /></Field>
        {rules.metadata === "keep" && <p className="ins-note">{t("inspector.gpsWarning")}</p>}
      </fieldset>
    </div>
  );
}
