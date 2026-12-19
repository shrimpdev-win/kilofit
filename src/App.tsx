import { memo, useEffect, useRef } from "react";
import { WorkbenchContext, useWorkspaceController, useWorkbench } from "./workbench";
import { useFileDrop } from "./useFileDrop";
import { TitleBar } from "./components/TitleBar";
import { CommandBar } from "./components/CommandBar";
import { Sidebar } from "./components/Sidebar";
import { QueueTable } from "./components/QueueTable";
import { EmptyDropzone } from "./components/EmptyDropzone";
import { Inspector } from "./components/Inspector";
import { validateRunSettings } from "./components/RuleFields";
import { CompareModal } from "./components/CompareModal";
import { StatusBar } from "./components/StatusBar";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { PresetEditorDialog } from "./components/PresetEditorDialog";
import { AppNotice } from "./components/AppNotice";
import { Icon } from "./components/Icon";
import { I18nProvider, koT, useI18n } from "./lib/i18n";

/** Korean wording of the read-only banner (tests and docs refer to it). */
export const readOnlyMessage = koT("app.readOnly");

/** Persistent banner: only its own button closes it (Escape and other notices leave it alone). */
export function ReadOnlyNotice({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  return <div role="status" className="storage-notice">
    <Icon name="warn" size={14} /><span>{t("app.readOnly")}</span>
    <button type="button" className="pb-icon-btn pb-icon-btn--sm storage-notice-close" aria-label={t("app.readOnlyClose")} title={t("common.close")} onClick={onClose}><Icon name="x" size={14} /></button>
  </div>;
}

const Workbench = memo(function Workbench() {
  const w = useWorkbench();
  const { t } = useI18n();
  useEffect(() => { document.title = t("app.title"); }, [t]);
  const dragging = useFileDrop(w.queueId, w.busy || w.planning || !!w.editor || !!w.question || w.compareOpen, w.scan, w.reportError);
  const latest = useRef({ w, t });
  latest.current = { w, t };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { w, t } = latest.current;
      if (event.defaultPrevented || event.isComposing || w.editor || w.question || w.compareOpen || document.querySelector("dialog[open]")) return;
      const key = event.key.toLowerCase();
      const target = event.target as HTMLElement | null;
      const inField = !!target?.closest("input,[role=combobox],textarea,[contenteditable=true]");
      if (key === "escape") {
        if (w.openSidebar) w.setOpenSidebar(false);
        else if (w.notice) w.closeNotice();
        else if (w.busy) { event.preventDefault(); void w.control("cancel"); }
        return;
      }
      if (event.ctrlKey && !event.altKey && key === "o") {
        event.preventDefault(); void w.pick(event.shiftKey ? "folder" : "files");
      } else if (event.ctrlKey && key === "f") {
        event.preventDefault(); document.getElementById("queue-search")?.focus();
      } else if (event.ctrlKey && key === "enter") {
        event.preventDefault();
        if (document.activeElement?.matches('[data-invalid-draft="true"]')) return;
        if ((w.destination.replaceSource || w.outputPath) && !validateRunSettings(w.rules, w.destination, t)) void w.run();
      } else if (!inField && event.altKey && !event.ctrlKey && /^[1-9]$/.test(key) && !w.busy && !w.planning) {
        const shortcut = "alt+" + key;
        const preset = w.presets.find(p => p.shortcut?.toLowerCase() === shortcut);
        if (preset) { event.preventDefault(); w.applyPreset(preset.id); }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return <div className={dragging ? "app is-dragging" : "app"}>
    <TitleBar />
    <CommandBar />
    {w.readOnlyNotice && <ReadOnlyNotice onClose={w.closeReadOnlyNotice} />}
    <main className="workbench" aria-label={t("app.workspace")}>
      <Sidebar />
      <div className="queue-pane">
        {/* Once something was reported, a missing page is a failure. It must not turn back into "loading" when the toast closes. */}
        {w.loading || (w.queueId && !w.page && !w.noticeId) ? <div className="workspace-message" role="status">{t("app.loading")}</div> :
          !w.queueId ? <div className="workspace-message"><button type="button" className="pb-btn" onClick={w.restart}>{t("app.reopen")}</button></div> :
          w.items.length ? <QueueTable /> : <EmptyDropzone />}
      </div>
      <Inspector />
    </main>
    <StatusBar />
    {w.compareOpen && w.selected && <CompareModal />}
    {dragging && <div className="window-drop"><strong>{t("empty.dropOverlay")}</strong></div>}
    <AppNotice />
    {w.editor && <PresetEditorDialog key={w.editor.preset?.id ?? "new"} preset={w.editor.preset} initial={w.editor.initial}
      presets={w.presets} capabilities={w.capabilities} onSave={w.savePreset} onClose={() => w.setEditor(null)}
      onDelete={() => void w.presetAction("delete", w.editor?.preset?.id)}
      onDuplicate={draft => void w.presetAction("duplicate", w.editor?.preset?.id, draft)}
      onReset={() => void w.presetAction("reset", w.editor?.preset?.id)} />}
    {w.question && <ConfirmDialog {...w.question} onClose={() => w.answer(false)} onConfirm={() => w.answer(true)} />}
  </div>;
});

export default function App() {
  const controller = useWorkspaceController();
  return <I18nProvider locale={controller.locale}>
    <WorkbenchContext.Provider value={controller}><Workbench /></WorkbenchContext.Provider>
  </I18nProvider>;
}

