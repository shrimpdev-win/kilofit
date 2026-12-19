import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import type { Backend } from "./types";

function channel<T>(listener: (frame:T) => void) {
  const events = new Channel<T>();
  events.onmessage = listener;
  return events;
}

export const nativeBackend: Backend = {
  getCapabilities: () => invoke("get_capabilities"),
  openQueue: () => invoke("open_queue"),
  pickInputs: (queueId, kind, recursive) => invoke("pick_inputs", {queueId, kind, recursive}),
  importPaths: (queueId, paths, recursive) => invoke("import_paths", {queueId, paths, recursive}),
  listInputs: params => invoke("list_inputs", params),
  listInputIds: params => invoke("list_input_ids", params),
  removeInputs: (queueId, ids, expectedRevision) => invoke("remove_inputs", {queueId, ids, expectedRevision}),
  clearQueue: (queueId, expectedRevision) => invoke("clear_queue", {queueId, expectedRevision}),
  pickOutput: () => invoke("pick_output"),
  planBatch: params => invoke("plan_batch", params),
  confirmReplace: planId => invoke("confirm_replace", {planId}),
  estimateItem: (queueId, id, rules, rev) => invoke("estimate_item", {queueId, id, rules, rev}),
  estimateItems: (params, listener) => invoke("estimate_items", {...params, onEstimate:channel(listener)}),
  cancelEstimate: (queueId, estimateId) => invoke("cancel_estimate", {queueId, estimateId}),
  getPreview: (queueId, id, rules, rev, maxEdge = 768) => invoke("get_preview", {queueId, id, rules, rev, maxEdge}),
  startBatch: (params, listener) => invoke("start_batch", {...params, onProgress:channel(listener)}),
  controlJob: (jobId, action) => invoke("control_job", {jobId, action}),
  ackProgress: (jobId, seq) => invoke("ack_progress", {jobId, seq}),
  retryFailed: (params, listener) => invoke("retry_failed", {...params, onProgress:channel(listener)}),
  openOutputFolder: (jobId, fallbackPath) => invoke("open_output_folder", {jobId, fallbackPath}),
  listPresets: () => invoke("list_presets"),
  createPreset: (draft, expectedRevision) => invoke("create_preset", {draft, expectedRevision}),
  updatePreset: (id, draft, expectedRevision) => invoke("update_preset", {id, draft, expectedRevision}),
  deletePreset: (id, expectedRevision) => invoke("delete_preset", {id, expectedRevision}),
  reorderPresets: (ids, expectedRevision) => invoke("reorder_presets", {ids, expectedRevision}),
  resetBuiltinPreset: (id, expectedRevision) => invoke("reset_builtin_preset", {id, expectedRevision}),
  restoreBuiltinPresets: expectedRevision => invoke("restore_builtin_presets", {expectedRevision}),
  loadSettings: () => invoke("load_settings"),
  saveSettings: (settings, expectedRevision) => invoke("save_settings", {settings, expectedRevision}),
};

export function listenNativeDrop(listener: (event: DragDropEvent) => void) {
  return getCurrentWebview().onDragDropEvent(event => listener(event.payload));
}

