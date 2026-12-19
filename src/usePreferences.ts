import { useCallback, useEffect, useRef, useState } from "react";
import { applyAppearance, cacheAppearance, readInitialAppearance } from "./appearance";
import { backend } from "./lib/backend";
import { builtinPresets } from "./lib/presets";
import type { Preset, PresetDraft, PresetList, Settings } from "./lib/types";
import { isReadOnlyStorage, type Ask } from "./useBatch";
import type { ReportError } from "./useQueue";
import { koT, localizeBuiltinPreset, type Translate } from "./lib/i18n";

export type PresetAction = "new" | "edit" | "duplicate" | "up" | "down" | "delete" | "reset" | "restore";
type Editor = { preset: Preset | null; initial: PresetDraft };
const initialSettings: Settings = { v: 1, revision: 0, themeMode: "system", colorPalette: "cobalt", defaultOutputFolder: null, appShortcuts: {} };
const initialList: PresetList = { v: 1, revision: 0, items: [], deletedBuiltinIds: [] };

function asDraft(preset: PresetDraft): PresetDraft {
  const { name, description, colorTag, rules, shortcut, pattern } = preset;
  return { name, description, colorTag, rules: structuredClone(rules), shortcut, pattern };
}

export function usePresets(ask: Ask, reportError: ReportError, apply: (draft: PresetDraft) => void, readOnly = false, t: Translate = koT) {
  const localize = (preset: Preset) => localizeBuiltinPreset(preset, t.locale);
  const [list, setList] = useState(initialList);
  const [activePresetId, setActive] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [focusAfterDelete, setFocusAfterDelete] = useState<{ id: string | null } | null>(null);
  const canRestoreBuiltins = list.deletedBuiltinIds.length > 0 || list.items.some(p => p.builtinId && p.modified);
  const locked = useRef(false);
  const activate = useCallback((preset: Preset | null) => {
    setActive(preset?.id ?? null);
    if (preset) apply(preset);
  }, [apply]);
  const initialize = useCallback((next: PresetList) => {
    setList(next);
    activate(next.items[0] ?? null);
  }, [activate]);

  function applyPreset(id: string) {
    if (id === "") { activate(null); return; }
    const preset = list.items.find(p => p.id === id);
    if (preset) activate(preset);
  }

  async function recoverConflict(error: unknown) {
    const detail = error && typeof error === "object"
      ? String("code" in error ? error.code : "") + " " + String("message" in error ? error.message : "") : String(error);
    if (!/revision|stale|목록이 변경|다시 불러/i.test(detail)) return;
    try {
      const current = await backend.listPresets();
      setList(current);
      if (activePresetId && !current.items.some(p => p.id === activePresetId)) activate(current.items[0] ?? null);
    } catch (readError) { reportError(readError); }
  }

  async function savePreset(draft: PresetDraft) {
    if (!editor || locked.current) return;
    if (readOnly) { setEditor(null); return; }
    locked.current = true;
    const original = editor.preset;
    if (original?.builtinId) {
      const shown = editor.initial;
      draft = { ...draft,
        name: draft.name === shown.name ? original.name : draft.name,
        description: draft.description === shown.description ? original.description : draft.description };
    }
    try {
      const next = editor.preset ? await backend.updatePreset(editor.preset.id, draft, list.revision)
        : await backend.createPreset(draft, list.revision);
      const saved = editor.preset ? next.items.find(p => p.id === editor.preset?.id) : next.items.find(p => !list.items.some(old => old.id === p.id));
      setList(next);
      if (saved && (!editor.preset || saved.id === activePresetId)) activate(saved);
      setEditor(null);
    } catch (error) {
      // One banner instead of a dialog error plus a toast.
      if (isReadOnlyStorage(error)) { setEditor(null); reportError(error); return; }
      await recoverConflict(error); reportError(error); throw error;
    }
    finally { locked.current = false; }
  }

  async function presetAction(action: PresetAction, id?: string, editedDraft?: PresetDraft) {
    // Every preset action writes (or opens an editor that writes); read-only storage would reject it.
    if (locked.current || readOnly) return;
    const preset = list.items.find(p => p.id === id);
    if (action === "new") {
      const draft = asDraft(builtinPresets[0]);
      setEditor({ preset: null, initial: { ...draft, name: "", description: "", shortcut: null } });
      return;
    }
    if (action === "edit" && preset) {
      setEditor({ preset, initial: asDraft(localize(preset)) });
      return;
    }
    if (!preset && action !== "restore") return;
    locked.current = true;
    try {
      let next: PresetList;
      if (action === "restore") {
        if (!canRestoreBuiltins || !await ask(t("confirm.restoreTitle"), t("confirm.restoreBody"), t("common.restore"))) return;
        next = await backend.restoreBuiltinPresets(list.revision);
      } else if (preset && action === "duplicate") {
        const source = editedDraft ?? localize(preset);
        const base = t("editor.copyName", { name: source.name.trim() });
        let name = base, suffix = 2;
        while (list.items.some(p => p.name === name)) name = base + " " + suffix++;
        next = await backend.createPreset({ ...asDraft(source), name, shortcut: null }, list.revision);
      } else if (preset && action === "delete") {
        const question = t("confirm.deleteQuestion", { name: localize(preset).name });
        if (!await ask(t("confirm.deleteTitle"), preset.builtinId ? question + " " + t("confirm.deleteBuiltinNote") : question, t("common.delete"))) return;
        next = await backend.deletePreset(preset.id, list.revision);
      } else if (preset && action === "reset") {
        next = await backend.resetBuiltinPreset(preset.id, list.revision);
      } else if (preset && (action === "up" || action === "down")) {
        const ids = list.items.map(p => p.id);
        const index = ids.indexOf(preset.id);
        const target = index + (action === "up" ? -1 : 1);
        if (target < 0 || target >= ids.length) return;
        [ids[index], ids[target]] = [ids[target], ids[index]];
        next = await backend.reorderPresets(ids, list.revision);
      } else return;
      setList(next);
      setEditor(null);
      if (action === "delete" && preset) {
        const index = list.items.findIndex(p => p.id === preset.id);
        const neighbor = next.items[Math.min(index, next.items.length - 1)] ?? null;
        setFocusAfterDelete({ id: neighbor?.id ?? null });
        if (activePresetId === preset.id) activate(neighbor);
      } else if (action === "duplicate") {
        activate(next.items.find(p => !list.items.some(old => old.id === p.id)) ?? null);
      } else if ((activePresetId && !next.items.some(p => p.id === activePresetId)) || !list.items.length) {
        activate(next.items[0] ?? null);
      } else if (action === "restore" || (action === "reset" && preset?.id === activePresetId)) {
        activate(next.items.find(p => p.id === activePresetId) ?? null);
      }
    } catch (error) { await recoverConflict(error); reportError(error); }
    finally { locked.current = false; }
  }
  return { presets: list.items, activePresetId, editor, setEditor, initialize, applyPreset, savePreset, presetAction,
    canRestoreBuiltins, focusAfterDelete };
}

export function useAppearance(reportError: ReportError, readOnly = false) {
  const [settings, setSettings] = useState(() => ({ ...initialSettings, ...readInitialAppearance() }));
  const saved = useRef(settings);
  const lastRequest = useRef(0);
  const writes = useRef(Promise.resolve());
  const initialize = useCallback((value: Settings) => {
    saved.current = value;
    cacheAppearance(value);
    setSettings(value);
  }, []);
  const setAppearance = (patch: Partial<Settings>) => {
    const request = ++lastRequest.current;
    setSettings(old => ({ ...old, ...patch }));
    // Read-only storage: the change lasts for this session only, with no write and no repeated error.
    if (readOnly) return;
    writes.current = writes.current.then(async () => {
      try {
        saved.current = await backend.saveSettings({ ...saved.current, ...patch }, saved.current.revision);
        cacheAppearance(saved.current);
        if (request === lastRequest.current) setSettings(saved.current);
      } catch (error) {
        if (isReadOnlyStorage(error)) { reportError(error); return; }
        try {
          saved.current = await backend.loadSettings();
          cacheAppearance(saved.current);
        } catch { /* Retain the last confirmed settings when recovery cannot read them. */ }
        if (request === lastRequest.current) setSettings(saved.current);
        reportError(error);
      }
    });
  };
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => applyAppearance(settings, media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [settings.colorPalette, settings.themeMode]);
  return { settings, initialize, setAppearance };
}

