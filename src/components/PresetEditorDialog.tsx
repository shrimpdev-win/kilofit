import { useId, useState, type FormEvent } from "react";
import type { Capabilities, Preset, PresetDraft } from "../lib/types";
import { validatePattern, validatePreset } from "../lib/presets";
import { Field, RuleFields } from "./RuleFields";
import { Modal } from "./ConfirmDialog";
import { Select } from "./Select";
import { describeError, useI18n, type MessageKey, type Translate } from "../lib/i18n";

const tags: ReadonlyArray<[MessageKey, string]> = [
  ["editor.colorBlue", "#2563EB"], ["editor.colorTeal", "#0F766E"], ["editor.colorOchre", "#B45309"], ["editor.colorPurple", "#7C3AED"],
  ["editor.colorPink", "#BE185D"], ["editor.colorGray", "#475569"], ["editor.colorGreen", "#15803D"], ["editor.colorRed", "#B91C1C"],
];

type EditorField = "name" | "shortcut" | "pattern";

/** Which editor field a validatePreset message belongs to; "rules" for the rule fields (no single input). */
function fieldOf(message: string | null, draft: PresetDraft, t: Translate): EditorField | "rules" | null {
  if (!message) return null;
  if (message === t("editor.errNameRequired") || message === t("editor.errNameDuplicate")) return "name";
  if (message === t("editor.errShortcutUsed") || message === t("editor.errShortcutRange")) return "shortcut";
  if (message === validatePattern(draft.pattern, t)) return "pattern";
  return "rules";
}

type EditorProps = {
  preset: Preset | null;
  initial: PresetDraft;
  presets: Preset[];
  capabilities: Capabilities | null;
  onSave: (draft: PresetDraft) => Promise<void>;
  onClose: () => void;
  onDelete: () => void;
  onDuplicate: (draft: PresetDraft) => void;
  onReset: () => void;
};

export function PresetEditorDialog({ preset, initial, presets, capabilities, onSave, onClose, onDelete, onDuplicate, onReset }: EditorProps) {
  const { t, localizePreset } = useI18n();
  const [draft, setDraft] = useState<PresetDraft>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const validation = validatePreset(draft, [...presets, ...presets.map(localizePreset)], preset?.id, t);
  // Field errors wait until the field was left (or a save was attempted): a new preset must not open in red.
  const [touched, setTouched] = useState<ReadonlySet<EditorField>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const ids = { name: useId(), shortcut: useId(), pattern: useId() };
  const errorField = fieldOf(validation, draft, t);
  const fieldError = (field: EditorField) => errorField === field && (attempted || touched.has(field)) ? validation : null;
  const touch = (field: EditorField) => setTouched(current => current.has(field) ? current : new Set(current).add(field));
  const invalid = (field: EditorField) => fieldError(field) ? { "aria-invalid": true as const, "aria-describedby": ids[field] } : {};

  function change(patch: Partial<PresetDraft>) {
    setDraft(current => ({ ...current, ...patch }));
    setError("");
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (validation || saving) return;
    setSaving(true);
    try {
      await onSave({ ...draft, name: draft.name.trim() });
    } catch (err) {
      setError(err ? describeError(err, t) : t("editor.saveFailed"));
    } finally {
      setSaving(false);
    }
  }
  return (
    <Modal title={t(preset ? "editor.editTitle" : "editor.newTitle")} onClose={() => { if (!saving) onClose(); }} className="preset-editor">
      <form onSubmit={save}>
        <div className="editor-scroll">
          <fieldset className="ins-group group-card"><legend className="pb-overline">{t("editor.info")}</legend>
            <Field label={t("editor.name")} error={fieldError("name")} errorId={ids.name}><input autoFocus data-autofocus required value={draft.name}
              {...invalid("name")} onBlur={() => touch("name")} onChange={e => change({ name: e.target.value })} /></Field>
            <Field label={t("editor.description")}><input value={draft.description} onChange={e => change({ description: e.target.value })} /></Field>
            <div className="ins-field"><span>{t("editor.colorTag")}</span>
              <div className="ins-tags" role="group" aria-label={t("editor.colorTag")}>
                {tags.map(([key, color]) => <button key={color} type="button" title={t(key)} aria-label={t(key)} aria-pressed={draft.colorTag.toLowerCase() === color.toLowerCase()}
                  onClick={() => change({ colorTag: color })}><i style={{ backgroundColor: color }} /></button>)}
              </div>
            </div>
            <Field label={t("editor.shortcut")} error={fieldError("shortcut")} errorId={ids.shortcut}><Select label={t("editor.shortcut")} value={draft.shortcut ?? ""}
              {...invalid("shortcut")} onChange={shortcut => { touch("shortcut"); change({ shortcut: shortcut || null }); }}
              options={[{ value: "", label: t("common.none") }, ...Array.from({ length: 9 }, (_, i) => "Alt+" + (i + 1)).map(shortcut => {
                const assigned = presets.find(p => p.id !== preset?.id && p.shortcut === shortcut);
                return { value: shortcut, label: shortcut + (assigned ? " · " + localizePreset(assigned).name : "") };
              })]} /></Field>
          </fieldset>
          <RuleFields rules={draft.rules} capabilities={capabilities} onChange={rules => change({ rules })} />
          <fieldset className="ins-group group-card"><legend className="pb-overline">{t("editor.output")}</legend>
            <Field label={t("editor.pattern")} error={fieldError("pattern")} errorId={ids.pattern}><input value={draft.pattern} required
              {...invalid("pattern")} onBlur={() => touch("pattern")} onChange={e => change({ pattern: e.target.value })} /></Field>
          </fieldset>
        </div>
        {/* Rule errors (size, quality, …) and save failures have no single field, so they stay above the buttons. */}
        {((validation && errorField === "rules") || error) && <p className="dialog-error pb-field-error" role="alert">{error || validation}</p>}
        <footer className="dialog-actions">
          {preset && <><button type="button" className="pb-btn pb-btn--danger dialog-delete" disabled={saving} onClick={onDelete}>{t("common.delete")}</button>
            <button type="button" className="pb-btn" disabled={saving || !!validation} onClick={() => onDuplicate({ ...draft, name: draft.name.trim() })}>{t("common.duplicate")}</button>
            {preset.builtinId && <button type="button" className="pb-btn" disabled={saving || !preset.modified} onClick={onReset}>{t("sidebar.resetDefault")}</button>}</>}
          <span className="ins-spacer" />
          <button type="button" className="pb-btn" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="ins-primary pb-btn pb-btn--accent" disabled={!!validation || saving}>{t(saving ? "common.saving" : "common.save")}</button>
        </footer>
      </form>
    </Modal>
  );
}
