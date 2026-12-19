import { beforeEach, expect, it, vi } from "vitest";
import { Channel, invoke } from "@tauri-apps/api/core";
import { nativeBackend as api } from "./nativeBackend";
import { builtinPresets } from "./presets";
import type { Backend, Destination, QueueSort, Settings } from "./types";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: class { onmessage?: (message: unknown) => void; },
}));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: vi.fn() }));
beforeEach(() => vi.mocked(invoke).mockReset());

const draft = builtinPresets[0], rules = draft.rules;
const queueId = "queue", id = "item", ids = [id], expectedRevision = 12;
const jobId = "job", planId = "plan", requestId = "request", rev = 7;
const sort: QueueSort = { by: "order", dir: "asc" };
const filter = { states: [], formats: [] };
const list = { queueId, query: "photo", sort, filter };
const destination: Destination = { folderId: null, folderPath: "out", pattern: "{name}", preserveTree: false, collision: "number", replaceSource: false };
const settings: Settings = { v: 1, revision: 12, themeMode: "system", colorPalette: "cobalt", defaultOutputFolder: null, appShortcuts: {} };

type Case = [command: string, call: () => Promise<unknown>, payload?: object];
const ordinary = {
  getCapabilities: ["get_capabilities", () => api.getCapabilities()],
  openQueue: ["open_queue", () => api.openQueue()],
  pickInputs: ["pick_inputs", () => api.pickInputs(queueId, "folder", true), { queueId, kind: "folder", recursive: true }],
  importPaths: ["import_paths", () => api.importPaths(queueId, ["file.jpg"], false), { queueId, paths: ["file.jpg"], recursive: false }],
  listInputs: ["list_inputs", () => api.listInputs({ ...list, offset: 250, limit: 100 }), { ...list, offset: 250, limit: 100 }],
  listInputIds: ["list_input_ids", () => api.listInputIds(list), list],
  removeInputs: ["remove_inputs", () => api.removeInputs(queueId, ids, expectedRevision), { queueId, ids, expectedRevision }],
  clearQueue: ["clear_queue", () => api.clearQueue(queueId, expectedRevision), { queueId, expectedRevision }],
  pickOutput: ["pick_output", () => api.pickOutput()],
  planBatch: ["plan_batch", () => api.planBatch({ queueId, expectedRevision, ids, rules, destination }), { queueId, expectedRevision, ids, rules, destination }],
  confirmReplace: ["confirm_replace", () => api.confirmReplace(planId), { planId }],
  estimateItem: ["estimate_item", () => api.estimateItem(queueId, id, rules, rev), { queueId, id, rules, rev }],
  cancelEstimate: ["cancel_estimate", () => api.cancelEstimate(queueId, "estimate"), { queueId, estimateId: "estimate" }],
  getPreview: ["get_preview", () => api.getPreview(queueId, id, rules, rev, 1536), { queueId, id, rules, rev, maxEdge: 1536 }],
  controlJob: ["control_job", () => api.controlJob(jobId, "pause"), { jobId, action: "pause" }],
  ackProgress: ["ack_progress", () => api.ackProgress(jobId, 9), { jobId, seq: 9 }],
  openOutputFolder: ["open_output_folder", () => api.openOutputFolder(jobId, "out"), { jobId, fallbackPath: "out" }],
  listPresets: ["list_presets", () => api.listPresets()],
  createPreset: ["create_preset", () => api.createPreset(draft, expectedRevision), { draft, expectedRevision }],
  updatePreset: ["update_preset", () => api.updatePreset(id, draft, expectedRevision), { id, draft, expectedRevision }],
  deletePreset: ["delete_preset", () => api.deletePreset(id, expectedRevision), { id, expectedRevision }],
  reorderPresets: ["reorder_presets", () => api.reorderPresets(ids, expectedRevision), { ids, expectedRevision }],
  resetBuiltinPreset: ["reset_builtin_preset", () => api.resetBuiltinPreset(id, expectedRevision), { id, expectedRevision }],
  restoreBuiltinPresets: ["restore_builtin_presets", () => api.restoreBuiltinPresets(expectedRevision), { expectedRevision }],
  loadSettings: ["load_settings", () => api.loadSettings()],
  saveSettings: ["save_settings", () => api.saveSettings(settings, expectedRevision), { settings, expectedRevision }],
} satisfies Record<Exclude<keyof Backend, "estimateItems" | "startBatch" | "retryFailed">, Case>;

for (const [command, call, payload] of Object.values(ordinary)) {
  it(command, async () => {
    const response = { sentinel: command };
    vi.mocked(invoke).mockResolvedValue(response);
    expect(await call()).toBe(response);
    expect(vi.mocked(invoke).mock.calls).toEqual([payload ? [command, payload] : [command]]);
  });
}

it("uses the default preview edge", async () => {
  await api.getPreview(queueId, id, rules, rev);
  expect(invoke).toHaveBeenCalledWith("get_preview", { queueId, id, rules, rev, maxEdge: 768 });
});

const listener = vi.fn();
const channels = [
  ["estimate_items", "onEstimate", () => api.estimateItems({ queueId, ids, rules, rev }, listener), { queueId, ids, rules, rev }],
  ["start_batch", "onProgress", () => api.startBatch({ planId, requestId, approvalId: null }, listener), { planId, requestId, approvalId: null }],
  ["retry_failed", "onProgress", () => api.retryFailed({ jobId, ids, requestId }, listener), { jobId, ids, requestId }],
] as const;
it.each(channels)("%s forwards channel messages", async (command, key, call, params) => {
  await call();
  expect(vi.mocked(invoke).mock.calls).toEqual([[command, { ...params, [key]: expect.any(Channel) }]]);
  const payload = vi.mocked(invoke).mock.calls[0][1] as Record<string, Channel<unknown>>;
  const message = { seq: 1 };
  listener.mockClear();
  payload[key].onmessage(message);
  expect(listener.mock.calls).toEqual([[message]]);
});
