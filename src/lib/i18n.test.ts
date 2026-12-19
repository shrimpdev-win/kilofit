import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import {
  I18nProvider, LOCALES, MESSAGES, createTranslator, detectSystemLocale, formatMessage,
  describeError, describeReason, errorKeyFor, hasHangul, koT, type MessageKey, isLocale, localeFromTag, localizeBuiltinPreset, resolveLocale, useI18n,
} from "./i18n";
import { backend } from "./backend";
import { usePresets } from "../usePreferences";
import { builtinPresets } from "./presets";
import type { Locale } from "./types";

const ids = LOCALES.map(l => l.id);
const flat = (locale: Locale) => Object.entries(MESSAGES[locale]).flatMap(([group, entries]) =>
  Object.entries(entries as Record<string, unknown>).map(([key, value]) => [`${group}.${key}`, value] as const));
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();

afterEach(() => vi.unstubAllGlobals());

describe("사전", () => {
  it("지원 언어 4개를 정해진 순서와 표기로 제공한다", () => {
    expect(LOCALES).toEqual([
      { id: "ko", short: "KO", label: "한국어" },
      { id: "en", short: "EN", label: "English" },
      { id: "ja", short: "JA", label: "日本語" },
      { id: "zh-CN", short: "ZH", label: "简体中文" },
    ]);
    expect(Object.keys(MESSAGES).sort()).toEqual([...ids].sort());
  });

  it("4개 언어의 그룹과 키가 100% 같다", () => {
    const base = flat("ko").map(([k]) => k);
    expect(base.length).toBeGreaterThan(250);
    for (const id of ids) {
      expect(Object.keys(MESSAGES[id])).toEqual(Object.keys(MESSAGES.ko));
      expect(flat(id).map(([k]) => k)).toEqual(base);
    }
  });

  it("빈 문자열이나 문자열이 아닌 값이 없다", () => {
    for (const id of ids) {
      const bad = flat(id).filter(([, v]) => typeof v !== "string" || !v.trim()).map(([k]) => `${id}:${k}`);
      expect(bad).toEqual([]);
    }
  });

  it("자리표시자가 모든 언어에서 같다", () => {
    const base = new Map(flat("ko").map(([k, v]) => [k, placeholders(v as string)]));
    for (const id of ids) {
      const diff = flat(id).filter(([k, v]) => placeholders(v as string).join() !== base.get(k)!.join()).map(([k]) => `${id}:${k}`);
      expect(diff).toEqual([]);
    }
  });

  it("한국어가 아닌 사전에는 한글이 남아 있지 않다", () => {
    for (const id of ids.filter(i => i !== "ko")) {
      expect(flat(id).filter(([, v]) => /[가-힣]/.test(v as string)).map(([k]) => k)).toEqual([]);
    }
  });

  it("지시서의 핵심 문구를 한국어 사전에 담고 있다", () => {
    const t = createTranslator("ko");
    expect(t("app.title")).toBe("딱맞춤 · KiloFit");
    expect(t("compare.afterEstimate")).toBe("결과 (예상)");
    expect(t("compare.generating")).toBe("고해상도 미리보기 생성 중…");
    expect(t("inspector.tabConvert")).toBe("변환 설정");
    expect(t("inspector.tabOutput")).toBe("출력 규칙");
    expect(t("run.runN", { n: 12 })).toBe("12장 일괄 변환");
    expect(t("queue.estimateBasis", { measured: 3, total: 10 })).toBe("예상 · 3/10장 기준");
    expect(createTranslator("en")("app.title")).toBe("KiloFit");
  });
});

describe("번역 함수", () => {
  it("자리표시자를 바꾸고, 값이 없으면 그대로 둔다", () => {
    expect(formatMessage("{n}장 · {name}", { n: 3, name: "웹" })).toBe("3장 · 웹");
    expect(formatMessage("{n}장 · {name}", { n: 0 })).toBe("0장 · {name}");
    expect(formatMessage("{n}장")).toBe("{n}장");
  });

  it("언어마다 다른 문장을 돌려준다", () => {
    expect(createTranslator("en")("run.runN", { n: 5 })).toBe("Convert 5 images");
    expect(createTranslator("ja")("run.runN", { n: 5 })).toBe("5枚を一括変換");
    expect(createTranslator("zh-CN")("run.runN", { n: 5 })).toBe("批量转换 5 张");
  });

  it("영어는 1이면 단수, 그 밖에는 복수 낱말을 쓴다", () => {
    const en = createTranslator("en");
    expect(en("run.runN", { n: 1 })).toBe("Convert 1 image");
    expect(en("run.runN", { n: 0 })).toBe("Convert 0 images");
    expect(en("queue.estimateFailedCount", { n: 1 })).toBe("1 estimate failed");
    expect(en("queue.estimateFailedCount", { n: 2 })).toBe("2 estimates failed");
    expect(en("status.items", { n: 1 })).toBe("1 item");
    expect(en("scan.duplicates", { n: 1 })).toBe("1 duplicate skipped");
    expect(formatMessage("{n|a|b}", {})).toBe("{n|a|b}");
    // Every other English {n} sentence must read correctly for 1 (no "1 images").
    const one = Object.entries(MESSAGES.en).flatMap(([group, entries]) => Object.entries(entries as Record<string, string>)
      .filter(([, v]) => v.includes("{n}")).map(([key]) => en(`${group}.${key}` as MessageKey, { n: 1 })));
    expect(one.filter(text => /\b1 \w+s\b/.test(text) && !/\b1 (was|is|has)\b/.test(text))).toEqual([]);
  });

  it("오류 코드 dropInWindow는 언어별 문장으로 바뀐다", () => {
    const error = { code: "dropInWindow", message: koT("errors.dropInWindow") };
    expect(describeError(error, createTranslator("en"))).toBe("Drop the files onto the desktop window.");
    expect(describeError(error, koT)).toBe("데스크톱 창에 파일을 놓아 주세요.");
  });

  it("모르는 키나 언어는 안전하게 처리한다", () => {
    const t = createTranslator("en") as (key: string) => string;
    expect(t("nope.missing")).toBe("nope.missing");
    expect(t("nodot")).toBe("nodot");
    expect(createTranslator("fr" as Locale)("common.close")).toBe("닫기");
  });
});

describe("언어 감지", () => {
  const withLanguage = (language: string | undefined) => vi.stubGlobal("navigator", { language });

  it.each([
    ["ko-KR", "ko"], ["ko", "ko"], ["ja-JP", "ja"], ["JA", "ja"],
    ["zh-CN", "zh-CN"], ["zh-TW", "zh-CN"], ["zh-Hans", "zh-CN"],
    ["en-US", "en"], ["fr-FR", "en"], ["de", "en"],
  ] as const)("navigator.language %s → %s", (language, expected) => {
    withLanguage(language);
    expect(detectSystemLocale()).toBe(expected);
  });

  it("언어를 알 수 없으면 한국어", () => {
    withLanguage("");
    expect(detectSystemLocale()).toBe("ko");
    withLanguage(undefined);
    expect(detectSystemLocale()).toBe("ko");
    vi.stubGlobal("navigator", undefined);
    expect(detectSystemLocale()).toBe("ko");
  });

  it("navigator를 읽다 오류가 나도 한국어", () => {
    vi.stubGlobal("navigator", { get language(): string { throw new Error("blocked") } });
    expect(detectSystemLocale()).toBe("ko");
  });

  it("저장된 언어를 우선하고, 없거나 잘못되면 시스템 언어를 쓴다", () => {
    withLanguage("ja-JP");
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("zh-CN")).toBe("zh-CN");
    expect(resolveLocale(null)).toBe("ja");
    expect(resolveLocale(undefined)).toBe("ja");
    expect(resolveLocale("fr" as Locale)).toBe("ja");
  });

  it("언어 태그 도우미", () => {
    expect(localeFromTag("  ")).toBeNull();
    expect(localeFromTag("ko_KR")).toBe("ko");
    expect(isLocale("zh-CN")).toBe(true);
    expect(isLocale("zh")).toBe(false);
  });
});

describe("내장 프리셋 번역", () => {
  it("수정하지 않은 내장 6종은 현재 언어로 이름과 설명을 바꾼다", () => {
    for (const id of ids) {
      const t = createTranslator(id);
      builtinPresets.forEach((p, i) => {
        const out = localizeBuiltinPreset(p, id);
        expect(out.name).toBe(t(`builtin.p${i + 1}Name` as Parameters<typeof t>[0]));
        expect(out.description).toBe(t(`builtin.p${i + 1}Desc` as Parameters<typeof t>[0]));
        expect(out.rules).toBe(p.rules);
        expect(out.id).toBe(p.id);
      });
    }
    expect(localizeBuiltinPreset(builtinPresets[0], "en").name).toBe("Web & Blog");
  });

  it("한국어 사전의 내장 이름은 presets.ts와 같다", () => {
    builtinPresets.forEach(p => {
      const out = localizeBuiltinPreset(p, "ko");
      expect([out.name, out.description]).toEqual([p.name, p.description]);
    });
  });

  it("사용자가 수정했거나 직접 만든 프리셋은 원문을 그대로 둔다", () => {
    const edited = { ...builtinPresets[1], modified: true, name: "내 스토어", description: "직접 고침" };
    expect(localizeBuiltinPreset(edited, "en")).toBe(edited);
    const mine = { ...builtinPresets[0], id: "u1", builtinId: null, name: "나만의 설정" };
    expect(localizeBuiltinPreset(mine, "ja")).toBe(mine);
    const unknown = { ...builtinPresets[0], builtinId: "P9" };
    expect(localizeBuiltinPreset(unknown, "zh-CN")).toBe(unknown);
    expect(localizeBuiltinPreset({ ...builtinPresets[2], builtinId: "p3" }, "en").name).toBe("Email & Uploads");
  });
});

describe("React 컨텍스트", () => {
  const wrap = (locale: Locale) => ({ children }: { children?: ReactNode }) => createElement(I18nProvider, { locale }, children);

  it("Provider 밖에서는 한국어", () => {
    const { result } = renderHook(() => useI18n());
    expect(result.current.locale).toBe("ko");
    expect(result.current.t("common.close")).toBe("닫기");
  });

  it("locale, t, localizePreset를 제공하고 문서 lang을 맞춘다", () => {
    const { result, rerender } = renderHook(() => useI18n(), { wrapper: wrap("ja") });
    expect(result.current.locale).toBe("ja");
    expect(result.current.t("status.items", { n: 4 })).toBe("4件");
    expect(result.current.localizePreset(builtinPresets[5]).name).toBe("容量だけ軽く");
    expect(document.documentElement.lang).toBe("ja");
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });

  it("언어를 바꾸면 값이 새로 만들어진다", () => {
    let locale: Locale = "en";
    const { result, rerender } = renderHook(() => useI18n(), {
      wrapper: ({ children }: { children?: ReactNode }) => createElement(I18nProvider, { locale }, children),
    });
    expect(result.current.t("common.cancel")).toBe("Cancel");
    locale = "zh-CN";
    rerender();
    expect(result.current.t("common.cancel")).toBe("取消");
    expect(document.documentElement.lang).toBe("zh-CN");
  });
});

it.each(ids)("translates all new UI labels and native errors in %s", locale => {
  const t = createTranslator(locale);
  const uiKeys: MessageKey[] = ["command.clearQueue","command.clearQueueTitle","output.chooseFolderRequired","status.overwriteOn","inspector.failureReason","inspector.minTried","title.restore"];
  const codes = `animated unsupportedFormat formatMismatch cloudUnavailable metadataLimit metadataUnsupported colorProfile codecError decodePanic inputChanged sourceProtected sourceFormatMismatch targetChanged outputConflict approvalRequired writeFailed storage scanFailure unknownQueue unknownJob requestConflict invalidAction invalidSequence previewTooLarge unknownEstimate resizeFailed invalidSize invalidFilter journalVersionUnsupported linkedPath invalidPath`.split(" ");
  for (const code of codes) {
    const key = errorKeyFor(code);
    expect(key).toBe("errors." + code);
    expect(describeReason(code, t)).toBe(t(key!));
    uiKeys.push(key!);
  }
  for (const key of uiKeys) {
    const value = t(key, { size: "12 KB" });
    expect(value).not.toBe(key);
    expect(value.trim()).not.toBe("");
    if (locale !== "ko") expect(hasHangul(value)).toBe(false);
  }
  expect(t("inspector.minTried", { size: "12 KB" })).toContain("12 KB");
});

it.each(ids)("translates each factory field independently after rule changes in %s", locale => {
  const t = createTranslator(locale);
  const modified = { ...builtinPresets[0], rules: builtinPresets[1].rules, modified: true };
  expect(localizeBuiltinPreset(modified, locale)).toMatchObject({ name: t("builtin.p1Name"), description: t("builtin.p1Desc") });
  expect(localizeBuiltinPreset({ ...modified, name: "My preset" }, locale)).toMatchObject({ name: "My preset", description: t("builtin.p1Desc") });
  expect(localizeBuiltinPreset({ ...modified, description: "Shop" }, locale)).toMatchObject({ name: t("builtin.p1Name"), description: "Shop" });
});

it("compares untouched builtin fields to the language snapshot taken when editing began", async () => {
  const ask = vi.fn(), report = vi.fn(), apply = vi.fn();
  const { result, rerender } = renderHook(({ locale }: { locale: Locale }) =>
    usePresets(ask, report, apply, false, createTranslator(locale)), { initialProps: { locale: "en" as Locale } });
  const list = { v: 1 as const, revision: 1, items: builtinPresets, deletedBuiltinIds: [] };
  const save = vi.spyOn(backend, "updatePreset").mockResolvedValue(list);
  try {
    act(() => result.current.initialize(list));
    await act(() => result.current.presetAction("edit", "P1"));
    const draft = result.current.editor!.initial;
    expect(draft.name).toBe(createTranslator("en")("builtin.p1Name"));
    rerender({ locale: "ja" });
    await act(() => result.current.savePreset({ ...draft, pattern: "{width}" }));
    expect(save.mock.lastCall![1]).toMatchObject({ name: builtinPresets[0].name, description: builtinPresets[0].description });
  } finally { save.mockRestore(); }
});
