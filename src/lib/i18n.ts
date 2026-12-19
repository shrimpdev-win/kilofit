// 4개 언어(ko, en, ja, zh-CN) 번역 모듈.
// - 사전: ./locales/*.ts (ko.ts가 기준 키 타입 `Messages`)
// - 번역 함수: createTranslator(locale)("group.key", { n: 3 })
// - React: <I18nProvider locale=...>, useI18n() → { locale, t, localizePreset }
import { createContext, createElement, useContext, useEffect, useMemo, type ReactNode } from "react";
import type { Locale, Preset } from "./types";
import { ko, type Messages } from "./locales/ko";
import { en } from "./locales/en";
import { ja } from "./locales/ja";
import { zhCN } from "./locales/zh";

export type { Locale } from "./types";
export type { Messages } from "./locales/ko";

export const LOCALES: ReadonlyArray<{ id: Locale; short: string; label: string }> = [
  { id: "ko", short: "KO", label: "한국어" },
  { id: "en", short: "EN", label: "English" },
  { id: "ja", short: "JA", label: "日本語" },
  { id: "zh-CN", short: "ZH", label: "简体中文" },
];

export const DEFAULT_LOCALE: Locale = "ko";

export const MESSAGES: Readonly<Record<Locale, Messages>> = { ko, en, ja, "zh-CN": zhCN };

/** "group.key" 형태의 모든 번역 키 */
export type MessageKey = { [G in keyof Messages]: `${G & string}.${keyof Messages[G] & string}` }[keyof Messages];

export type MessageVars = Record<string, string | number>;
/** 번역 함수. 어느 언어의 함수인지 `locale`로 알 수 있다. */
export type Translate = ((key: MessageKey, vars?: MessageVars) => string) & { readonly locale: Locale };

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && LOCALES.some(l => l.id === value);
}

/** 언어 태그(예: "ko-KR", "ja", "zh-TW")를 지원 언어로 바꾼다. 비어 있으면 null. */
export function localeFromTag(tag: string | null | undefined): Locale | null {
  const t = (tag ?? "").trim().toLowerCase();
  if (!t) return null;
  if (t.startsWith("ko")) return "ko";
  if (t.startsWith("ja")) return "ja";
  if (t.startsWith("zh")) return "zh-CN";
  return "en";
}

/** 운영체제·브라우저 언어로 고른다. 언어를 알 수 없으면 한국어로 둔다. */
export function detectSystemLocale(): Locale {
  try {
    const nav = typeof navigator === "undefined" ? undefined : navigator;
    return localeFromTag(nav?.language) ?? DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

/** 저장된 값이 올바르면 그것을, 없거나 잘못됐으면 시스템 언어를 쓴다. */
export function resolveLocale(saved: Locale | null | undefined): Locale {
  return isLocale(saved) ? saved : detectSystemLocale();
}

const pluralRules = new Map<string, Intl.PluralRules>();
function pluralCategory(value: number, locale: string) {
  let rules = pluralRules.get(locale);
  if (!rules) pluralRules.set(locale, rules = new Intl.PluralRules(locale));
  return rules.select(value);
}

/**
 * "{n}장" 같은 자리표시자를 바꾼다. 값이 없는 자리표시자는 그대로 둔다.
 * 복수형: "{n|image|images}"는 n이 단수(영어 1)면 앞, 아니면 뒤 낱말을 고른다. 숫자는 따로 "{n}"으로 쓴다.
 */
export function formatMessage(template: string, vars?: MessageVars, locale = "en"): string {
  if (!vars) return template;
  const has = (name: string) => Object.prototype.hasOwnProperty.call(vars, name);
  return template
    .replace(/\{(\w+)\|([^|{}]*)\|([^|{}]*)\}/g, (whole, name: string, one: string, other: string) =>
      has(name) ? (pluralCategory(Number(vars[name]), locale) === "one" ? one : other) : whole)
    .replace(/\{(\w+)\}/g, (whole, name: string) => has(name) ? String(vars[name]) : whole);
}

function lookup(messages: Messages, key: string): string | undefined {
  const dot = key.indexOf(".");
  if (dot < 0) return undefined;
  const group = (messages as unknown as Record<string, Record<string, unknown>>)[key.slice(0, dot)];
  const value = group?.[key.slice(dot + 1)];
  return typeof value === "string" ? value : undefined;
}

const translators = new Map<Locale, Translate>();

/** 언어별 번역 함수. 키가 없으면 한국어, 그래도 없으면 키 자체를 돌려준다. */
export function createTranslator(locale: Locale): Translate {
  const safe = isLocale(locale) ? locale : DEFAULT_LOCALE;
  let t = translators.get(safe);
  if (!t) {
    const messages = MESSAGES[safe];
    t = Object.assign((key: MessageKey, vars?: MessageVars) =>
      formatMessage(lookup(messages, key) ?? lookup(ko, key) ?? key, vars, safe), { locale: safe });
    translators.set(safe, t);
  }
  return t;
}

/** 한국어 번역 함수. 언어를 넘기지 않은 호출의 기본값이다. */
export const koT: Translate = createTranslator("ko");

export const hasHangul = (text: string) => /[ᄀ-ᇿ㄰-㆏가-힣]/.test(text);

const BUILTIN_KEYS: Readonly<Record<string, readonly [MessageKey, MessageKey]>> = {
  P1: ["builtin.p1Name", "builtin.p1Desc"],
  P2: ["builtin.p2Name", "builtin.p2Desc"],
  P3: ["builtin.p3Name", "builtin.p3Desc"],
  P4: ["builtin.p4Name", "builtin.p4Desc"],
  P5: ["builtin.p5Name", "builtin.p5Desc"],
  P6: ["builtin.p6Name", "builtin.p6Desc"],
};

type Localizable = Pick<Preset, "builtinId" | "modified" | "name" | "description">;

/** Translate factory text independently of changes to the other preset fields. */
export function localizeBuiltinPreset<T extends Localizable>(preset: T, locale: Locale): T {
  if (preset.builtinId == null) return preset;
  const keys = BUILTIN_KEYS[preset.builtinId.toUpperCase()];
  if (!keys) return preset;
  const t = createTranslator(locale);
  const name = preset.name === koT(keys[0]) ? t(keys[0]) : preset.name;
  const description = preset.description === koT(keys[1]) ? t(keys[1]) : preset.description;
  return name === preset.name && description === preset.description ? preset : { ...preset, name, description };
}

/** 백엔드 오류 코드 → 사전 키 */
const ERROR_KEYS: Readonly<Record<string, MessageKey>> = {
  animated: "errors.animated",
  dropInWindow: "errors.dropInWindow",
  unsupportedFormat: "errors.unsupportedFormat",
  formatMismatch: "errors.formatMismatch",
  cloudUnavailable: "errors.cloudUnavailable",
  metadataLimit: "errors.metadataLimit",
  metadataUnsupported: "errors.metadataUnsupported",
  colorProfile: "errors.colorProfile",
  codecError: "errors.codecError",
  decodePanic: "errors.decodePanic",
  inputChanged: "errors.inputChanged",
  sourceProtected: "errors.sourceProtected",
  sourceFormatMismatch: "errors.sourceFormatMismatch",
  targetChanged: "errors.targetChanged",
  outputConflict: "errors.outputConflict",
  approvalRequired: "errors.approvalRequired",
  writeFailed: "errors.writeFailed",
  storage: "errors.storage",
  scanFailure: "errors.scanFailure",
  unknownQueue: "errors.unknownQueue",
  unknownJob: "errors.unknownJob",
  requestConflict: "errors.requestConflict",
  invalidAction: "errors.invalidAction",
  invalidSequence: "errors.invalidSequence",
  previewTooLarge: "errors.previewTooLarge",
  unknownEstimate: "errors.unknownEstimate",
  resizeFailed: "errors.resizeFailed",
  invalidSize: "errors.invalidSize",
  invalidFilter: "errors.invalidFilter",
  journalVersionUnsupported: "errors.journalVersionUnsupported",
  linkedPath: "errors.linkedPath",
  invalidPath: "errors.invalidPath",
  readOnlyStorage: "app.readOnly",
  diskFull: "errors.diskFull",
  destinationUnavailable: "errors.destinationUnavailable",
  recoveryRequired: "errors.recoveryRequired",
  memoryLimit: "errors.memory",
  decodeFailed: "errors.unreadable",
  invalidImage: "errors.unreadable",
  accessDenied: "errors.accessDenied",
  jobBusy: "errors.jobBusy",
  canceled: "errors.canceled",
  noTargets: "errors.noTargets",
  invalidSelection: "errors.noTargets",
  revisionConflict: "errors.staleList",
  staleRevision: "errors.staleList",
  unknownPlan: "errors.planExpired",
  unknownInput: "errors.notFound",
  notFound: "errors.notFound",
  unknownFolder: "errors.noOutputFolder",
  invalidPattern: "editor.errPattern",
  validation: "errors.validation",
  previewError: "errors.previewFailed",
  estimateError: "errors.estimateFailed",
  encodeFailed: "errors.encodeFailed",
  fileLocked: "errors.fileLocked",
  collision: "errors.collision",
  noSavings: "errors.noSavings",
  targetUnmet: "predict.targetUnmet",
  skipGrowth: "predict.skipGrowth",
  holdCrop: "predict.holdCrop",
  needFormat: "predict.needFormat",
};

/** 오류·사유 코드에 맞는 사전 키 (모르면 undefined) */
export const errorKeyFor = (code: string | null | undefined): MessageKey | undefined => code ? ERROR_KEYS[code] : undefined;

function errorParts(error: unknown): { code: string; message: string } {
  if (error && typeof error === "object") {
    const code = "code" in error && typeof error.code === "string" ? error.code : "";
    const message = "message" in error && error.message != null ? String(error.message) : "";
    return { code, message };
  }
  return { code: "", message: error == null ? "" : String(error) };
}

/**
 * 오류를 현재 언어의 문장으로 바꾼다.
 * - 한국어: 백엔드가 보낸 한국어 문장을 그대로 쓰고, 없으면 코드에 맞는 문장을 쓴다.
 * - 다른 언어: 코드에 맞는 번역을 쓰고, 모르는 코드인데 문장에 한글이 있으면 일반 문장으로 바꾼다.
 */
export function describeError(error: unknown, t: Translate = koT): string {
  const { code, message } = errorParts(error);
  const key = ERROR_KEYS[code];
  if (t.locale === "ko") return message.trim() || (key ? t(key) : code ? t("errors.generic", { code }) : t("errors.genericNoCode"));
  if (key) return t(key);
  if (message.trim() && !hasHangul(message)) return message;
  return code ? t("errors.generic", { code }) : t("errors.genericNoCode");
}

/** 행의 실패·건너뜀 사유(코드 또는 문장)를 현재 언어로 바꾼다. */
export function describeReason(reason: string | null | undefined, t: Translate = koT): string {
  if (!reason) return "";
  const key = ERROR_KEYS[reason];
  if (key) return t(key);
  return t.locale !== "ko" && hasHangul(reason) ? t("errors.genericNoCode") : reason;
}

export type I18nValue = {
  locale: Locale;
  t: Translate;
  localizePreset: <T extends Localizable>(preset: T) => T;
};

function makeValue(locale: Locale): I18nValue {
  return { locale, t: createTranslator(locale), localizePreset: preset => localizeBuiltinPreset(preset, locale) };
}

const I18nContext = createContext<I18nValue>(makeValue(DEFAULT_LOCALE));

/** 하위 화면에 언어를 전한다. 문서의 lang 속성도 함께 바꿔 화면 낭독기가 올바르게 읽게 한다. */
export function I18nProvider({ locale, children }: { locale: Locale; children?: ReactNode }) {
  const safe = isLocale(locale) ? locale : DEFAULT_LOCALE;
  const value = useMemo(() => makeValue(safe), [safe]);
  useEffect(() => {
    if (typeof document !== "undefined") document.documentElement.lang = safe;
  }, [safe]);
  return createElement(I18nContext.Provider, { value }, children);
}

/** Provider 밖에서는 한국어를 쓴다. */
export function useI18n(): I18nValue {
  return useContext(I18nContext);
}
