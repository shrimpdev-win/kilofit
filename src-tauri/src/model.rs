use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub type Id = String;
pub type AppResult<T> = Result<T, ApiError>;
pub fn new_id() -> Id {
    uuid::Uuid::new_v4().to_string()
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Resize {
    Keep,
    LongEdge { pixels: u32 },
    Width { pixels: u32 },
    Height { pixels: u32 },
    Percent { value: f64 },
    Fit { width: u32, height: u32 },
    Crop { width: u32, height: u32 },
    Pad { width: u32, height: u32 },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Compression {
    Quality {
        quality: u8,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        quality_by_format: Option<BTreeMap<String, u8>>,
    },
    Target {
        max_bytes: u64,
        allow_shrink: bool,
    },
    Lossless,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rules {
    pub resize: Resize,
    pub prevent_upscale: bool,
    pub filter: String,
    pub format: String,
    pub compression: Compression,
    pub metadata: String,
    pub background_rgb: [u8; 3],
    pub guard_growth: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    pub folder_id: Option<Id>,
    pub folder_path: Option<String>,
    pub pattern: String,
    pub preserve_tree: bool,
    pub collision: String,
    pub replace_source: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JobState {
    pub state: String,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: Id,
    pub outcome: String,
    pub reason: Option<String>,
    pub input_bytes: u64,
    pub output_bytes: Option<u64>,
    pub output_id: Option<Id>,
    pub output_name: Option<String>,
    pub output_path: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub min_tried_bytes: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub total: usize,
    pub written: usize,
    pub kept_original: usize,
    pub skipped: usize,
    pub failed: usize,
    pub canceled: usize,
    pub input_bytes_with_output: u64,
    pub output_bytes: u64,
    pub elapsed_ms: u64,
    pub items_per_second: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub v: u8,
    pub job_id: Id,
    pub seq: u64,
    pub state: String,
    pub reason: Option<String>,
    pub summary: Summary,
    pub rows: Vec<Row>,
    pub needs_refresh: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ImageRef {
    pub url: String,
    pub rev: u64,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiError {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub item_id: Option<Id>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanIssue {
    pub display_name: String,
    pub code: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub duplicates: usize,
    pub unsupported: Vec<ScanIssue>,
    pub denied: Vec<ScanIssue>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueueFilter {
    pub states: Vec<String>,
    pub formats: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSort {
    pub by: String,
    pub dir: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: Id,
    pub display_name: String,
    pub relative_dir: String,
    pub format: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    pub has_alpha: bool,
    pub has_exif: bool,
    pub outcome: String,
    pub reason: Option<String>,
    pub output_bytes: Option<u64>,
    pub output_width: Option<u32>,
    pub output_height: Option<u32>,
    pub output_format: Option<String>,
    pub output_name: Option<String>,
    pub thumb: Option<ImageRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueueCounts {
    pub all: usize,
    pub wait: usize,
    pub done: usize,
    pub warn: usize,
    pub fail: usize,
    pub by_format: BTreeMap<String, usize>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuePage {
    pub queue_id: Id,
    pub revision: u64,
    pub total_count: usize,
    pub matched_count: usize,
    pub counts: QueueCounts,
    pub items: Vec<QueueItem>,
    pub next_cursor: Option<String>,
    pub active_scan_ids: Vec<Id>,
    pub report: ScanReport,
    pub default_output_path: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Estimate {
    pub id: Id,
    pub width: u32,
    pub height: u32,
    pub output_format: String,
    pub estimated_bytes: Option<u64>,
    pub predicted: String,
    pub quality_used: Option<u8>,
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EstimateFrame {
    pub estimate_id: Id,
    pub queue_id: Id,
    pub rev: u64,
    pub seq: u64,
    pub rows: Vec<Estimate>,
    pub estimated_count: usize,
    pub total_selected: usize,
    pub sampled_input_bytes: u64,
    pub sampled_output_bytes: Option<u64>,
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResult {
    pub rev: u64,
    pub before: ImageRef,
    pub after: ImageRef,
    pub estimate: Estimate,
    pub is_final: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchPlan {
    pub plan_id: Id,
    pub target_count: usize,
    pub output_folder_display: String,
    pub conflicts: Vec<String>,
    pub warnings: Vec<String>,
    pub examples: Vec<String>,
    pub requires_replace_approval: bool,
    pub requires_overwrite_confirm: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetDraft {
    pub name: String,
    pub color_tag: String,
    pub description: String,
    pub rules: Rules,
    pub pattern: String,
    pub shortcut: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    pub id: Id,
    pub builtin_id: Option<String>,
    pub modified: bool,
    #[serde(flatten)]
    pub draft: PresetDraft,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetList {
    pub v: u8,
    pub revision: u64,
    pub items: Vec<Preset>,
    pub deleted_builtin_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub v: u8,
    pub revision: u64,
    pub theme_mode: String,
    pub color_palette: String,
    #[serde(default)]
    pub locale: Option<String>,
    pub default_output_folder: Option<String>,
    pub app_shortcuts: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub read_formats: Vec<String>,
    pub write_formats: Vec<String>,
    pub modes_by_format: BTreeMap<String, Vec<String>>,
    pub metadata_by_format: BTreeMap<String, Vec<String>>,
    pub features: Features,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    pub lossy_webp: bool,
    pub avif_output: bool,
    pub fit_compare: bool,
    pub pixel_compare: bool,
    pub preset_crud: bool,
    /// True when stored settings/presets come from a newer schema and writes are refused.
    pub storage_read_only: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputFolderRef {
    pub folder_id: Id,
    pub display_path: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub scan_id: Id,
    pub added: usize,
    pub report: ScanReport,
}

impl ApiError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_owned(),
            message: message.into(),
            retryable: false,
            item_id: None,
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}
impl std::error::Error for ApiError {}
