import { useRef, useState } from "react";
import { useWorkbench } from "../workbench";
import { dimensions, formatBytes, formatSavings, outputName, validatePattern } from "../lib/presets";
import { defaultOutputPattern, Field, RuleFields, validateRunSettings } from "./RuleFields";
import type { Summary } from "../lib/types";
import { estimateBasis } from "./queueTotals";
import { estimateErrorText } from "../useQueue";
import { describeReason, useI18n, type MessageKey } from "../lib/i18n";
import { Icon } from "./Icon";
import { Select } from "./Select";
import "../styles/inspector.css";

const tabs: readonly MessageKey[] = ["inspector.tabConvert", "inspector.tabOutput"];
const predictionNotes: Record<string, MessageKey> = {
  keepOriginal: "predict.keepOriginal", skipGrowth: "predict.skipGrowth", targetUnmet: "predict.targetUnmet",
  holdCrop: "predict.holdCrop", needFormat: "predict.needFormat",
};

export function BatchAnnouncement({ notice }: {
  notice: { id: number; state: "completed" | "canceled"; summary: Summary } | null;
}) {
  const { t } = useI18n();
  const s = notice?.summary;
  return <div className="sr" role="status" aria-label={t("run.announceRegion")} aria-live="polite" aria-atomic="true">
    {notice && s && <span key={notice.id}>
      {t(notice.state === "completed" ? "run.announceDone" : "run.announceCanceled", {
        total: s.total, saved: s.written + s.keptOriginal, skipped: s.skipped, failed: s.failed, canceled: s.canceled })}
    </span>}
  </div>;
}

function RunControls({ missingOutput }: { missingOutput: boolean }) {
  const wb = useWorkbench();
  const { t } = useI18n();
  const { summary, checked, jobState, busy, terminalNotice } = wb;
  const { actual, measured, failed, input: before, output: after } = wb.totals;
  const finished = (s: Summary) => s.written + s.keptOriginal + s.failed + s.skipped + s.canceled;
  const ruleProblem = validateRunSettings(wb.rules, wb.destination, t);
  const runDisabled = wb.planning || missingOutput || !!ruleProblem;
  const jobLabel = t(jobState === "paused" ? "run.paused" : jobState === "pausing" ? "run.pausing" : jobState === "blocked" ? "run.blocked" : jobState === "canceling" ? "run.canceling" : "run.running");
  return <div className="inspector-footer">
    <BatchAnnouncement notice={terminalNotice} />
    {ruleProblem && <p className="ins-note" role="alert">{ruleProblem}</p>}
    {busy ? <div className="ins-progress">
      <div className="ins-progress-text"><strong>{jobLabel}</strong><span>{summary ? t("run.rate", { done: finished(summary), total: summary.total, speed: summary.itemsPerSecond.toFixed(1) }) : t("run.preparing")}</span></div>
      <div className={"ins-progress-track" + (jobState === "running" ? " is-running" : "")}>
        <progress aria-label={t("run.progress")} max={summary?.total || 1} value={summary ? finished(summary) : 0} />
        <i style={{ width: (summary?.total ? 100 * finished(summary) / summary.total : 0) + "%" }} />
      </div>
      <div className="ins-job-actions">
        <button type="button" className="pb-btn" disabled={jobState === "canceling" || jobState === "pausing" || (jobState === "blocked" && wb.blockedReason === "recoveryRequired")}
          onClick={() => wb.control(jobState === "paused" || jobState === "blocked" ? "resume" : "pause")}>{t(jobState === "paused" || jobState === "blocked" ? "run.resume" : "run.pause")}</button>
        <button type="button" className="pb-btn" onClick={() => wb.control("cancel")} disabled={jobState === "canceling"}>{t("common.cancel")}</button>
      </div>
    </div> : <>
      <div className="ins-summary">
        <span>{actual ? t(jobState === "canceled" ? "run.canceled" : "run.finished", { saved: actual.written + actual.keptOriginal, total: actual.total }) : estimateBasis(measured, checked.size, failed, t)}</span>
        {actual || before > 0 ? <strong>{formatBytes(before)} → {formatBytes(after)}</strong> : <strong>–</strong>}
      </div>
      {missingOutput && <p className="ins-note">{t("output.chooseFolderRequired")}</p>}
      <div className="ins-job-actions">
        {/* With failures, "retry failed" is the most likely next step, so it comes first and stands out. */}
        {summary && summary.failed > 0 && <button type="button" className="pb-btn pb-btn--danger ins-retry" disabled={runDisabled} onClick={wb.retry}>
          <Icon name="retry" size={14} />{t("run.retryFailed")}</button>}
        {!wb.destination.replaceSource && <button type="button" className="pb-btn" disabled={wb.planning} onClick={wb.pickOutput}>{t("output.chooseFolder")}</button>}
        {summary && <button type="button" className="pb-btn" onClick={wb.openOutput}>{t("run.openOutput")}</button>}
      </div>
      <div className="ins-run-bar">
        <button type="button" className="ins-primary run-button pb-btn pb-btn--accent pb-btn--large" disabled={!checked.size || runDisabled}
          aria-keyshortcuts="Control+Enter" onClick={wb.run}>
          <Icon name="play" size={14} /><span>{checked.size ? t("run.runN", { n: checked.size }) : t("inspector.runEmpty")}</span>
          {checked.size > 0 && <kbd className="pb-kbd ins-run-kbd" aria-hidden="true">Ctrl+Enter</kbd>}</button>
      </div>
    </>}
  </div>;
}

export function Inspector() {
  const wb = useWorkbench();
  const { t } = useI18n();
  const { selected, rules, destination, capabilities, currentResult } = wb;
  const missingOutput = !wb.destination.replaceSource && !wb.outputPath;
  const failedSelection = selected?.outcome === "failed" || selected?.outcome === "skipped";
  const minTried = failedSelection ? wb.minTriedById[selected.id] : undefined;
  const [tab, setTab] = useState(0);
  const tabButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const dims = selected ? dimensions(selected.width, selected.height, rules) : null;
  const estimate = selected ? wb.estimates[selected.id] : undefined;
  const width = currentResult ? selected?.outputWidth : estimate?.width ?? dims?.width;
  const height = currentResult ? selected?.outputHeight : estimate?.height ?? dims?.height;
  const resultSize = currentResult ? selected?.outputBytes : estimate?.estimatedBytes;
  const resultFormat = (currentResult ? selected?.outputFormat : estimate?.outputFormat ?? (rules.format === "source" ? selected?.format : rules.format)) ?? "";
  const selectedOrdinal = wb.items.filter(it => wb.checked.has(it.id)).findIndex(it => it.id === selected?.id) + 1;
  const patternError = destination.replaceSource ? null : validatePattern(destination.pattern, t);
  const nameExample = selected && width && height && !patternError ? outputName(selected.displayName, width, height, resultFormat, destination.pattern, selectedOrdinal || 1) : null;
  const note = estimate && predictionNotes[estimate.predicted] ? t(predictionNotes[estimate.predicted]) : undefined;
  const estimateError = selected && !estimate ? wb.estimateErrors?.[selected.id] : undefined;
  // Failed (or unestimable) items must not keep showing a green "saved" figure from the estimate.
  const failureText = !selected ? "" : selected.outcome === "failed"
    ? t("inspector.failedMeta", { reason: selected.reason ? describeReason(selected.reason, t) : t("queue.statusFailed") })
    : selected.outcome === "skipped" ? [t("queue.statusSkipped"), selected.reason ? describeReason(selected.reason, t) : ""].filter(Boolean).join(" · ")
    : estimateError ? t("queue.estimateFailed") : "";
  return <aside className="inspector" aria-label={t("inspector.region")}>
    <div className="ins-heading">
      <div className="ins-thumb">{selected?.thumb?.url ? <img src={selected.thumb.url} alt="" /> : <Icon name="image" size={18} />}</div>
      <div className="ins-selected-file"><h2 title={selected?.displayName}>{selected?.displayName || t("inspector.selectedImage")}</h2>
        {!selected ? <div className="ins-heading-meta">{t("inspector.selectImage")}</div> : failureText ? <div className={"ins-heading-meta " + (selected.outcome === "skipped" ? "is-caution" : "is-failed")}
          title={failureText}>{formatBytes(selected.bytes)} → – · <span>{failureText}</span></div> :
          <div className="ins-heading-meta">{formatBytes(selected.bytes)} → {resultSize == null ? "–" : formatBytes(resultSize)}
            {resultSize != null && resultSize < selected.bytes && <b> · {t("inspector.saved", { pct: formatSavings(selected.bytes, resultSize) })}</b>}
          </div>}
      </div>
      <button className="ins-compare-button pb-btn" type="button" disabled={!selected}
        title={t("inspector.compareLargeTitle")} aria-haspopup="dialog"
        onClick={() => selected && wb.openCompare(selected.id)}>{t("inspector.compareLarge")}</button>
    </div>
    <div role="tablist" aria-label={t("inspector.tabs")} className="ins-tabs">
      {tabs.map((name, i) => <button type="button" key={name} ref={node => { tabButtons.current[i] = node; }}
        role="tab" id={"ins-tab-" + i} aria-controls={"ins-panel-" + i} aria-selected={tab === i} tabIndex={tab === i ? 0 : -1}
        onClick={() => setTab(i)} onKeyDown={e => {
          const next = { ArrowRight: 1 - i, ArrowLeft: 1 - i, Home: 0, End: 1 }[e.key];
          if (next !== undefined) { e.preventDefault(); setTab(next); tabButtons.current[next]?.focus(); }
        }}>{t(name)}</button>)}
    </div>
    {(failedSelection && (selected.reason || minTried != null)) || estimateError ? <div className={"ins-alert ins-failure" + (selected?.outcome === "skipped" ? " is-caution" : "")}>
      <Icon name="warn" size={16} />
      <div>
        {failedSelection && selected.reason && <div><strong>{t("inspector.failureReason")}</strong> · {describeReason(selected.reason, t)}</div>}
        {failedSelection && minTried != null && <div>{t("inspector.minTried", { size: formatBytes(minTried) })}</div>}
        {!failedSelection && estimateError && <div>{t("queue.estimateFailedReason", { reason: estimateErrorText(estimateError, t) })}</div>}
      </div>
    </div> : null}
    {tabs.map((name, i) => <div role="tabpanel" id={"ins-panel-" + i} aria-labelledby={"ins-tab-" + i}
      hidden={tab !== i} key={name} tabIndex={0} className="ins-panel">
      {tab === i && i === 0 && <>
        {!estimateError && note && <p className="ins-note">{note}</p>}
        <fieldset disabled={wb.busy || wb.planning} className="ins-lock"><RuleFields rules={rules} onChange={wb.setRules} capabilities={capabilities} /></fieldset>
      </>}
      {tab === i && i === 1 && <fieldset disabled={wb.busy || wb.planning} className="ins-lock ins-output">
        <fieldset className="ins-group group-card" disabled={destination.replaceSource}><legend className="pb-overline">{t("output.location")}</legend>
          <div className="ins-path"><output className={missingOutput ? "ins-missing-output" : undefined} title={wb.outputPath}>{missingOutput ? t("output.chooseFolderRequired") : wb.outputPath || t("output.replaceSource")}</output>
            <button type="button" className="pb-btn" onClick={wb.pickOutput}>{t("common.change")}</button></div>
          <label className="ins-check"><input type="checkbox" checked={destination.preserveTree} onChange={e => wb.setDestination({ ...destination, preserveTree: e.target.checked })} />{t("output.keepTree")}</label>
        </fieldset>
        <fieldset className="ins-group group-card"><legend className="pb-overline">{t("output.fileName")}</legend>
          <Field label={t("output.pattern")}><input disabled={destination.replaceSource} value={destination.pattern} onChange={e => wb.setDestination({ ...destination, pattern: e.target.value })} /></Field>
          {patternError ? <p className="ins-note">{patternError}</p> : !destination.replaceSource && nameExample && <p className="ins-example"><span>{t("output.example")}</span><output>{nameExample}</output></p>}
          <Field label={t("output.collision")}><Select label={t("output.collision")} disabled={destination.replaceSource} value={destination.collision}
            onChange={collision => wb.setDestination({ ...destination, collision })}
            options={[{ value: "number", label: t("output.collisionNumber") }, { value: "skip", label: t("output.collisionSkip") },
              { value: "overwrite", label: t("output.collisionOverwrite") }]} /></Field>
          <label className="ins-check"><input type="checkbox" checked={destination.replaceSource} onChange={e => {
            const replaceSource = e.currentTarget.checked;
            wb.setDestination(old => ({ ...old, replaceSource,
              pattern: replaceSource && validatePattern(old.pattern, t) ? defaultOutputPattern : old.pattern }));
          }} />{t("output.replaceSource")}</label>
          {destination.replaceSource && <p className="ins-note">{t("output.replaceSourceNote")}</p>}
        </fieldset>
      </fieldset>}
    </div>)}
    <RunControls missingOutput={missingOutput} />
  </aside>;
}
