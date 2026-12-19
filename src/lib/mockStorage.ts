import { builtinPresets, validatePreset } from "./presets";
import type { Backend, Preset, PresetDraft, PresetList, Settings } from "./types";
import { isLocale } from "./i18n";

/** Errors carry the same codes as the native backend so the UI can translate them. */
const fail = (code: string, message: string) => Object.assign(Error(message), {code, retryable: false, itemId: null});

export function requireRevision(actual: number, expected: number) {
  if (actual !== expected) throw fail("revisionConflict", "목록이 변경되었습니다. 다시 불러온 뒤 시도하세요.");
}

export const defaultSettings: Settings = {
  v: 1, revision: 0, themeMode:"system", colorPalette:"cobalt", defaultOutputFolder:null, appShortcuts:{},
};

type StorageMethods = Pick<Backend, "listPresets" | "createPreset" | "updatePreset" | "deletePreset" | "reorderPresets" |
  "resetBuiltinPreset" | "restoreBuiltinPresets" | "loadSettings" | "saveSettings">;

export function createStorage(storage?: Storage): StorageMethods {
  function load<T extends {v: 1}>(key: string, defaults: T): T {
    try {
      const value = JSON.parse(storage?.getItem("imagefit." + key) ?? "null") as T | null;
      if (value?.v === 1) return value;
    } catch { /* Recover from unavailable or corrupt browser storage. */ }
    return structuredClone(defaults);
  }
  let presets = load<PresetList>("presets", {v:1, revision:0, items:builtinPresets, deletedBuiltinIds:[]});
  let settings = load("settings", defaultSettings);

  function edit(expected: number, fn: (next: PresetList) => void) {
    const current = load("presets", presets);
    requireRevision(current.revision, expected);
    const next = structuredClone(current);
    fn(next);
    for (const preset of next.items) {
      const error = validatePreset(preset, next.items, preset.id);
      if (error) throw fail("validation", error);
    }
    next.revision++;
    storage?.setItem("imagefit.presets", JSON.stringify(next));
    presets = next;
    return structuredClone(next);
  }

  function checked(draft: PresetDraft, items: Preset[], id?: string): PresetDraft {
    const error = validatePreset(draft, items, id);
    if (error) throw fail("validation", error);
    const {name, colorTag, description, shortcut, pattern, rules} = draft;
    return structuredClone({name:name.trim(), colorTag, description, shortcut, pattern, rules});
  }

  function reset(next: PresetList, originals: Preset[]) {
    const restoringIds = new Set(originals.map(p => p.id));
    const others = next.items.filter(p => !restoringIds.has(p.id));
    const nameKey = (name: string) => name.trim().toLocaleLowerCase();
    const factoryNames = new Set(originals.map(p => nameKey(p.name)));
    const usedNames = new Set([...factoryNames, ...others.map(p => nameKey(p.name))]);
    const occupiedKeys = new Set(others.map(p => p.shortcut?.toLowerCase()));

    for (const preset of others) {
      if (!factoryNames.has(nameKey(preset.name))) continue;
      const stem = preset.name;
      let name = stem + " (Custom)";
      for (let n = 2; usedNames.has(nameKey(name)); n++) {
        name = stem + " (Custom " + n + ")";
      }
      preset.name = name;
      usedNames.add(nameKey(name));
      if (preset.builtinId) preset.modified = true;
    }

    for (const original of originals) {
      const restored = structuredClone(original);
      if (restored.shortcut && occupiedKeys.has(restored.shortcut.toLowerCase())) restored.shortcut = null;
      const position = next.items.findIndex(p => p.id === original.id);
      if (position >= 0) next.items[position] = restored;
      else next.items.splice(builtinPresets.indexOf(original), 0, restored);
    }
    next.deletedBuiltinIds = next.deletedBuiltinIds.filter(id => !restoringIds.has(id));
  }

  return {
    listPresets: async () => structuredClone(load("presets", presets)),
    loadSettings: async () => structuredClone(load("settings", settings)),
    async saveSettings(value, expected) {
      requireRevision(load("settings", settings).revision, expected);
      // Same contract as the native storage: only null/undefined or one of the four supported locales.
      if (value.locale != null && !isLocale(value.locale)) throw fail("validation", "지원하지 않는 언어입니다.");
      const next = structuredClone({...value, revision: expected + 1});
      storage?.setItem("imagefit.settings", JSON.stringify(next));
      settings = next;
      return structuredClone(settings);
    },
    createPreset: async (draft, expected) => edit(expected, next => {
      next.items.push({...checked(draft, next.items), id:crypto.randomUUID(), builtinId:null, modified:false});
    }),
    updatePreset: async (id, draft, expected) => edit(expected, next => {
      const old = next.items.find(p => p.id === id);
      if (!old) throw fail("notFound", "프리셋을 찾을 수 없습니다.");
      const value = checked(draft, next.items, id);
      Object.assign(old, value);
      const original = builtinPresets.find(p => p.builtinId === old.builtinId);
      old.modified = !!original && Object.keys(value).some(key =>
        JSON.stringify(original[key as keyof PresetDraft]) !== JSON.stringify(value[key as keyof PresetDraft]));
    }),
    deletePreset: async (id, expected) => edit(expected, next => {
      const target = next.items.find(p => p.id === id);
      if (!target) throw fail("notFound", "프리셋을 찾을 수 없습니다.");
      if (target.builtinId) next.deletedBuiltinIds.push(target.builtinId);
      next.items = next.items.filter(p => p.id !== id);
    }),
    reorderPresets: async (ids, expected) => edit(expected, next => {
      if (new Set(ids).size !== next.items.length || ids.length !== next.items.length) throw fail("validation", "순서 목록이 올바르지 않습니다.");
      next.items = ids.map(id => {
        const p = next.items.find(it => it.id === id);
        if (!p) throw fail("notFound", "프리셋을 찾을 수 없습니다.");
        return p;
      });
    }),
    resetBuiltinPreset: async (id, expected) => edit(expected, next => {
      const original = builtinPresets.find(p => p.id === id);
      if (!original) throw fail("validation", "내장 프리셋을 선택하세요.");
      reset(next, [original]);
    }),
    restoreBuiltinPresets: async expected => edit(expected, next => {
      reset(next, builtinPresets);
    }),
  };
}
