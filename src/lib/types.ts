// FROZEN SHARED CONTRACT — src/lib/types.ts
// Frontend (React 19) and Backend (Tauri 2 Rust) MUST match these exact camelCase JSON shapes.

export type Id = string;
export type Format = "jpeg" | "png" | "webp" | "avif";

export type Resize =
  | { kind: "keep" }
  | { kind: "longEdge" | "width" | "height"; pixels: number }
  | { kind: "percent"; value: number }
  | { kind: "fit" | "crop" | "pad"; width: number; height: number };

export type Compression =
  | { kind: "quality"; quality: number; qualityByFormat?: Partial<Record<Format, number>> }
  | { kind: "target"; maxBytes: number; allowShrink: boolean }
  | { kind: "lossless" };

export type MetadataPolicy = "strip" | "copyright" | "keep";

export type Rules = {
  resize: Resize;
  preventUpscale: boolean;
  filter: "lanczos3" | "catmullRom" | "bilinear";
  format: Format | "source";
  compression: Compression;
  metadata: MetadataPolicy;
  backgroundRgb: [number, number, number];
  guardGrowth: boolean;
};

export type CollisionPolicy = "number" | "skip" | "overwrite";

export type Destination = {
  folderId: Id | null;
  folderPath: string | null;
  pattern: string;
  preserveTree: boolean;
  collision: CollisionPolicy;
  replaceSource: boolean;
};

export type State =
  | "running"
  | "pausing"
  | "paused"
  | "blocked"
  | "canceling"
  | "completed"
  | "canceled";

export type JobState =
  | { state: "blocked"; reason: "diskFull" | "destinationUnavailable" | "recoveryRequired" }
  | { state: Exclude<State, "blocked">; reason: null };

export type Outcome =
  | "queued"
  | "working"
  | "written"
  | "keptOriginal"
  | "skipped"
  | "failed"
  | "canceled";

export type Row = {
  id: Id;
  outcome: Outcome;
  reason: string | null;
  inputBytes: number;
  outputBytes: number | null;
  outputId: Id | null;
  outputName: string | null;
  outputPath: string | null;
  width: number | null;
  height: number | null;
  minTriedBytes: number | null;
};

export type Summary = {
  total: number;
  written: number;
  keptOriginal: number;
  skipped: number;
  failed: number;
  canceled: number;
  inputBytesWithOutput: number;
  outputBytes: number;
  elapsedMs: number;
  itemsPerSecond: number;
};

export type Frame = JobState & {
  v: 1;
  jobId: Id;
  seq: number;
  summary: Summary;
  rows: Row[];
  needsRefresh: boolean;
};

export type ImageRef = {
  url: string;
  rev: number;
  width: number;
  height: number;
};

export type ApiError = {
  code: string;
  message: string;
  retryable: boolean;
  itemId: Id | null;
};

export type ScanIssue = {
  displayName: string;
  code: string;
};

export type ScanReport = {
  duplicates: number;
  unsupported: ScanIssue[];
  denied: ScanIssue[];
};

export type QueueFilter = {
  states: Outcome[];
  formats: string[];
};

export type QueueSort = {
  by: "order" | "name" | "pixels" | "bytes" | "status";
  dir: "asc" | "desc";
};

export type QueueItem = {
  id: Id;
  displayName: string;
  relativeDir: string;
  format: string;
  bytes: number;
  width: number;
  height: number;
  hasAlpha: boolean;
  hasExif: boolean;
  outcome: Outcome;
  reason: string | null;
  outputBytes: number | null;
  outputWidth: number | null;
  outputHeight: number | null;
  outputFormat: string | null;
  outputName: string | null;
  thumb: ImageRef | null;
};

export type QueueCounts = {
  all: number;
  wait: number;
  done: number;
  warn: number;
  fail: number;
  byFormat: Record<string, number>;
};

export type QueuePage = {
  queueId: Id;
  revision: number;
  totalCount: number;
  matchedCount: number;
  counts: QueueCounts;
  items: QueueItem[];
  nextCursor: string | null;
  activeScanIds: Id[];
  report: ScanReport;
  defaultOutputPath: string | null;
};

export type EstimatePrediction =
  | "write"
  | "keepOriginal"
  | "skipGrowth"
  | "targetUnmet"
  | "holdCrop"
  | "needFormat";

export type Estimate = {
  id: Id;
  width: number;
  height: number;
  outputFormat: string;
  estimatedBytes: number | null;
  predicted: EstimatePrediction;
  qualityUsed: number | null;
  note: string | null;
};

export type EstimateFrame = {
  estimateId: Id;
  queueId: Id;
  rev: number;
  seq: number;
  rows: Estimate[];
  estimatedCount: number;
  totalSelected: number;
  sampledInputBytes: number;
  sampledOutputBytes: number | null;
  status: "running" | "completed" | "canceled";
  // Additive: per-item estimate failures (itemId = queue item id). Failed items are not in rows or sampled totals.
  errors?: ApiError[];
};

export type PreviewResult = {
  rev: number;
  before: ImageRef;
  after: ImageRef;
  estimate: Estimate;
  isFinal: boolean;
};

export type BatchPlan = {
  planId: Id;
  targetCount: number;
  outputFolderDisplay: string;
  conflicts: string[];
  warnings: string[];
  examples: string[];
  requiresReplaceApproval: boolean;
  requiresOverwriteConfirm: boolean;
};

export type ThemeMode = "system" | "light" | "dark";
export type ColorPalette = "cobalt" | "terracotta" | "emerald" | "violet" | "obsidian";
export type Locale = "ko" | "en" | "ja" | "zh-CN";

export type PresetDraft = {
  name: string;
  colorTag: string;
  description: string;
  rules: Rules;
  pattern: string;
  shortcut: string | null;
};

export type Preset = PresetDraft & {
  id: Id;
  builtinId: string | null;
  modified: boolean;
};

export type PresetList = {
  v: 1;
  revision: number;
  items: Preset[];
  deletedBuiltinIds: string[];
};

export type Settings = {
  v: 1;
  revision: number;
  themeMode: ThemeMode;
  colorPalette: ColorPalette;
  locale?: Locale | null;
  defaultOutputFolder: string | null;
  appShortcuts: Record<string, string>;
};

export type Capabilities = {
  readFormats: string[];
  writeFormats: Format[];
  modesByFormat: Record<string, Array<"quality" | "target" | "lossless">>;
  metadataByFormat: Record<string, MetadataPolicy[]>;
  features: {
    lossyWebp: boolean;
    avifOutput: boolean;
    fitCompare: boolean;
    pixelCompare: boolean;
    presetCrud: boolean;
    // Additive: settings/presets were written by a newer version; every save fails with `readOnlyStorage`.
    storageReadOnly: boolean;
  };
};

export type OutputFolderRef = {
  folderId: Id;
  displayPath: string;
};

export type ScanResult = {
  scanId: Id;
  added: number;
  report: ScanReport;
};

export interface Backend {
  getCapabilities(): Promise<Capabilities>;
  openQueue(): Promise<{ queueId: Id }>;
  pickInputs(queueId: Id, kind: "files" | "folder", recursive: boolean): Promise<ScanResult | null>;
  importPaths(queueId: Id, paths: string[], recursive: boolean): Promise<ScanResult>;
  listInputs(params: {
    queueId: Id;
    query: string;
    sort: QueueSort;
    filter: QueueFilter;
    offset: number;
    limit: number;
  }): Promise<QueuePage>;
  listInputIds(params: {
    queueId: Id;
    query: string;
    filter: QueueFilter;
  }): Promise<{ ids: Id[]; revision: number }>;
  removeInputs(queueId: Id, ids: Id[], expectedRevision: number): Promise<{ revision: number; removed: number }>;
  clearQueue(queueId: Id, expectedRevision: number): Promise<{ revision: number; removed: number }>;
  pickOutput(): Promise<OutputFolderRef | null>;
  planBatch(params: {
    queueId: Id;
    expectedRevision: number;
    ids: Id[];
    rules: Rules;
    destination: Destination;
  }): Promise<BatchPlan>;
  confirmReplace(planId: Id): Promise<{ approvalId: Id } | null>;
  estimateItem(queueId: Id, id: Id, rules: Rules, rev: number): Promise<{ rev: number; row: Estimate }>;
  estimateItems(
    params: { queueId: Id; ids: Id[]; rules: Rules; rev: number },
    onFrame: (frame: EstimateFrame) => void
  ): Promise<{ estimateId: Id }>;
  cancelEstimate(queueId: Id, estimateId: Id): Promise<void>;
  getPreview(queueId: Id, id: Id, rules: Rules, rev: number, maxEdge?: number): Promise<PreviewResult>;
  startBatch(
    params: { planId: Id; requestId: Id; approvalId: Id | null },
    onFrame: (frame: Frame) => void
  ): Promise<{ jobId: Id }>;
  controlJob(jobId: Id, action: "pause" | "resume" | "cancel"): Promise<JobState>;
  ackProgress(jobId: Id, seq: number): Promise<void>;
  retryFailed(
    params: { jobId: Id; ids: Id[]; requestId: Id },
    onFrame: (frame: Frame) => void
  ): Promise<{ jobId: Id }>;
  openOutputFolder(jobId: Id | null, fallbackPath: string | null): Promise<void>;
  listPresets(): Promise<PresetList>;
  createPreset(draft: PresetDraft, expectedRevision: number): Promise<PresetList>;
  updatePreset(id: Id, draft: PresetDraft, expectedRevision: number): Promise<PresetList>;
  deletePreset(id: Id, expectedRevision: number): Promise<PresetList>;
  reorderPresets(ids: Id[], expectedRevision: number): Promise<PresetList>;
  resetBuiltinPreset(id: Id, expectedRevision: number): Promise<PresetList>;
  restoreBuiltinPresets(expectedRevision: number): Promise<PresetList>;
  loadSettings(): Promise<Settings>;
  saveSettings(settings: Settings, expectedRevision: number): Promise<Settings>;
}
