import type { Format, Preset, PresetDraft, Resize, Rules } from "./types";
import { koT, type Translate } from "./i18n";

// Rust and browser presets may serialize equivalent fields in different orders.
const ruleKeys = new WeakMap<Rules, string>();
export function ruleKey(rules: Rules) {
  let key = ruleKeys.get(rules);
  if (!key) {
    key = JSON.stringify(rules, (_field, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
    ruleKeys.set(rules, key);
  }
  return key;
}

function preset(n: number, name: string, description: string, colorTag: string, resize: Resize, format: Rules["format"], quality = 85): Preset {
  return {
    id: "P" + n, builtinId: "P" + n, modified: false, name, description, colorTag,
    pattern: "{name}_compressed", shortcut: "Alt+" + n,
    rules: {
      resize, format, preventUpscale: true, guardGrowth: true, metadata: "strip",
      backgroundRgb: [255, 255, 255], filter: "lanczos3",
      compression: n === 3 ? {kind: "target", maxBytes: 500_000, allowShrink: false} : {kind: "quality", quality},
    },
  };
}

export const builtinPresets: Preset[] = [
  preset(1, "웹·블로그 최적화", "긴 변 1200px · WebP 82", "#2563EB", {kind:"longEdge", pixels:1200}, "webp", 82),
  preset(2, "스마트스토어 상세", "가로 860px · JPEG 85", "#0F766E", {kind:"width", pixels:860}, "jpeg"),
  preset(3, "이메일·제출용", "긴 변 1600px · 500 KB 이하", "#B45309", {kind:"longEdge", pixels:1600}, "jpeg"),
  preset(4, "SNS 정방형", "1080×1080 · 중앙 크롭", "#7C3AED", {kind:"crop", width:1080, height:1080}, "jpeg"),
  preset(5, "SNS 세로형", "1080×1350 · 4:5", "#BE185D", {kind:"crop", width:1080, height:1350}, "jpeg"),
  preset(6, "용량만 가볍게", "해상도·포맷 유지", "#475569", {kind:"keep"}, "source", 82),
];

export function dimensions(width: number, height: number, rules: Rules) {
  const r = rules.resize;
  let ratio = 1;
  switch (r.kind) {
    case "crop":
    case "pad": return {width: r.width, height: r.height};
    case "width": ratio = r.pixels / width; break;
    case "height": ratio = r.pixels / height; break;
    case "longEdge": ratio = r.pixels / Math.max(width, height); break;
    case "fit": ratio = Math.min(r.width / width, r.height / height); break;
    case "percent": ratio = r.value / 100; break;
  }
  if (rules.preventUpscale) ratio = Math.min(1, ratio);
  return { width: Math.max(1, Math.round(width * ratio)), height: Math.max(1, Math.round(height * ratio)) };
}

// 지원하는 4개 언어 모두 같은 숫자 표기(1,234.5)를 쓰므로 중립 로케일로 고정한다.
const decimal = new Intl.NumberFormat("en-US", {maximumFractionDigits:1});
export function formatBytes(n: number) {
  if (n < 1000) return decimal.format(n) + " B";
  if (n < 1_000_000) return decimal.format(n / 1000) + " KB";
  if (n < 1_000_000_000) return decimal.format(n / 1_000_000) + " MB";
  return decimal.format(n / 1_000_000_000) + " GB";
}

export function formatSavings(input: number, output: number) {
  if (!input) return "–";
  return decimal.format(100 * (input - output) / input) + "%";
}

function expandName(pattern: string, stem: string, width: number, height: number, index: number) {
  return pattern.replace(/\{(name|width|height|index(?::0(\+?0*[1-9]))?)\}/g, (_, token, pad) => {
    switch (token) {
      case "name": return stem;
      case "width": return String(width);
      case "height": return String(height);
      default: return String(index).padStart(Number(pad) || 1, "0");
    }
  });
}

export function validatePattern(pattern: string, t: Translate = koT) {
  const expanded = expandName(pattern, "image", 1, 1, 1);
  const first = expanded.split(".", 1)[0].replace(/\p{White_Space}+$/u, "").toUpperCase();
  if (pattern.length > 255 || expanded.length + 2 > 255 || !/[^\p{White_Space}]/u.test(expanded) ||
      expanded === "." || expanded === ".." || /[<>:"/\\|?*{}\u0000-\u001f\u007f-\u009f]/.test(expanded) ||
      /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|(?:COM|LPT)[1-9¹²³])$/.test(first)) {
    return t("editor.errPattern");
  }
  return null;
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const validQuality = (n: number) => positive(n) && n <= 100;
export function validatePreset(draft: PresetDraft, items: Preset[], editingId?: string, t: Translate = koT): string | null {
  if (!draft.name.trim()) return t("editor.errNameRequired");
  const other = items.filter(p => p.id !== editingId);
  if (other.some(p => p.name.trim().toLocaleLowerCase() === draft.name.trim().toLocaleLowerCase())) return t("editor.errNameDuplicate");
  if (draft.shortcut && other.some(p => p.shortcut?.toLowerCase() === draft.shortcut!.toLowerCase())) return t("editor.errShortcutUsed");
  if (draft.shortcut && !/^Alt\+[1-9]$/i.test(draft.shortcut)) return t("editor.errShortcutRange");
  const {resize, compression, format} = draft.rules;
  if (("pixels" in resize && !positive(resize.pixels)) ||
      ("width" in resize && (!positive(resize.width) || !positive(resize.height))) ||
      (resize.kind === "percent" && !(resize.value > 0 && Number.isFinite(resize.value)))) return t("editor.errSizePositive");
  if (compression.kind === "quality" && (!validQuality(compression.quality) || Object.values(compression.qualityByFormat ?? {}).some(q => !validQuality(q)))) return t("editor.errQualityRange");
  if (compression.kind === "target" && !positive(compression.maxBytes)) return t("editor.errTargetPositive");
  if (compression.kind === "lossless" && format === "jpeg") return t("editor.errJpegLossless");
  if (compression.kind === "quality" && format === "png") return t("editor.errPngQuality");
  if (draft.rules.backgroundRgb.some(c => !Number.isInteger(c) || c < 0 || c > 255)) return t("editor.errBackground");
  return validatePattern(draft.pattern, t);
}

export function outputName(name: string, width: number, height: number, format: Format | string, pattern: string, index: number) {
  const stem = name.replace(/\.[^.]+$/, "");
  const base = expandName(pattern, stem, width, height, index);
  return base + "." + (format === "jpeg" ? "jpg" : format);
}
