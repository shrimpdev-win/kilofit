use crate::{
    inputs::{Inputs, Source, fs::Stamp},
    jobs::{Budget, Jobs, cost, lock},
    model::*,
    pipeline,
    storage::validate_rules,
};
use rayon::prelude::*;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::Cursor,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Manager,
    http::{Response, StatusCode},
    ipc::Channel,
};

const CACHE_LIMIT: usize = 32 * 1024 * 1024;
// Keep the same number of pairs as the frontend's nativeCandidates history.
const COMPARISON_PAIR_LIMIT: usize = 6;
// The newest pair always stays, even if it alone exceeds this size.
const COMPARISON_BYTE_LIMIT: usize = 48 * 1024 * 1024;
#[derive(Default)]
struct Cache {
    entries: VecDeque<(String, Vec<u8>)>,
    bytes: usize,
}
impl Cache {
    fn get(&mut self, key: &str) -> Option<Vec<u8>> {
        let n = self.entries.iter().position(|(k, _)| k == key)?;
        let entry = self.entries.remove(n)?;
        let bytes = entry.1.clone();
        self.entries.push_back(entry);
        Some(bytes)
    }
    fn put(&mut self, key: String, data: Vec<u8>) -> AppResult<()> {
        if data.len() > CACHE_LIMIT {
            return Err(ApiError::new(
                "previewTooLarge",
                "미리보기 크기를 줄이세요.",
            ));
        }
        if let Some(i) = self.entries.iter().position(|(k, _)| k == &key) {
            self.bytes -= self.entries.remove(i).expect("entry exists").1.len();
        }
        while self.bytes + data.len() > CACHE_LIMIT {
            if let Some((_, old)) = self.entries.pop_front() {
                self.bytes -= old.len()
            } else {
                break;
            }
        }
        self.bytes += data.len();
        self.entries.push_back((key, data));
        Ok(())
    }
}
/// The file version and size an original's preview was rendered from.
#[derive(Clone, PartialEq)]
struct BeforeKey {
    id: Id,
    stamp: Stamp,
    edge: u32,
}
struct ComparisonPair {
    before_key: Option<BeforeKey>,
    /// Pairs of the same image share one original.
    images: [(String, Arc<Vec<u8>>); 2],
}
#[derive(Default)]
struct Comparisons(VecDeque<ComparisonPair>);
impl Comparisons {
    fn bytes(&self) -> usize {
        let mut seen = HashSet::new();
        self.0
            .iter()
            .flat_map(|pair| &pair.images)
            .filter(|(_, bytes)| seen.insert(Arc::as_ptr(bytes)))
            .map(|(_, bytes)| bytes.len())
            .sum()
    }
    fn push(&mut self, pair: ComparisonPair) {
        self.0.push_back(pair);
        while self.0.len() > COMPARISON_PAIR_LIMIT
            || (self.0.len() > 1 && self.bytes() > COMPARISON_BYTE_LIMIT)
        {
            self.0.pop_front();
        }
    }
    fn before(&self, key: &BeforeKey) -> Option<Arc<Vec<u8>>> {
        self.0
            .iter()
            .rev()
            .find(|pair| pair.before_key.as_ref() == Some(key))
            .map(|pair| pair.images[0].1.clone())
    }
}

pub struct Previews {
    cache: Mutex<Cache>,
    comparisons: Mutex<Comparisons>,
    estimate_workers: rayon::ThreadPool,
    estimates: Mutex<HashMap<Id, (Id, Arc<AtomicBool>)>>,
    selected_estimate: Mutex<Option<Arc<AtomicBool>>>,
    selected_preview: Mutex<Option<Arc<AtomicBool>>>,
    protocol_workers: rayon::ThreadPool,
}
impl Previews {
    pub fn new() -> Result<Self, rayon::ThreadPoolBuildError> {
        Ok(Self {
            cache: Mutex::default(),
            comparisons: Mutex::default(),
            estimate_workers: rayon::ThreadPoolBuilder::new()
                .num_threads(2)
                .thread_name(|i| format!("image-estimate-{i}"))
                .build()?,
            estimates: Mutex::default(),
            selected_estimate: Mutex::default(),
            selected_preview: Mutex::default(),
            protocol_workers: rayon::ThreadPoolBuilder::new()
                .num_threads(2)
                .thread_name(|i| format!("image-preview-{i}"))
                .build()?,
        })
    }
    #[cfg(test)]
    pub(crate) fn cache_pair(
        &self,
        before: Vec<u8>,
        after: Vec<u8>,
        rev: u64,
    ) -> AppResult<[ImageRef; 2]> {
        self.cache_comparison(None, Arc::new(before), Arc::new(after), rev)
    }
    fn cache_comparison(
        &self,
        before_key: Option<BeforeKey>,
        before: Arc<Vec<u8>>,
        after: Arc<Vec<u8>>,
        rev: u64,
    ) -> AppResult<[ImageRef; 2]> {
        let describe = |bytes: &[u8]| -> AppResult<_> {
            let (width, height) = image_size(bytes).ok_or_else(|| {
                ApiError::new("previewError", "미리보기 크기를 확인할 수 없습니다.")
            })?;
            let token = new_id();
            let reference = ImageRef {
                url: format!("http://imgbatch.localhost/preview/{token}"),
                rev,
                width,
                height,
            };
            Ok((token, reference))
        };
        let (first, first_ref) = describe(&before)?;
        let (second, second_ref) = describe(&after)?;
        lock(&self.comparisons).push(ComparisonPair {
            before_key,
            images: [(first, before), (second, after)],
        });
        Ok([first_ref, second_ref])
    }

    pub(crate) fn comparison(&self, id: &str) -> Option<Vec<u8>> {
        let bytes = lock(&self.comparisons)
            .0
            .iter()
            .flat_map(|pair| &pair.images)
            .find(|(key, _)| key == id)
            .map(|(_, bytes)| bytes.clone())?;
        // Copy for the response without holding the lock.
        Some(bytes.as_ref().clone())
    }
}
/// Reads the dimensions from an image header without decoding it.
fn image_size(bytes: &[u8]) -> Option<(u32, u32)> {
    let format = image::guess_format(bytes).ok()?;
    image::ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .ok()
}
fn one(app: &AppHandle, queue_id: &str, id: Id) -> AppResult<Source> {
    app.state::<Inputs>()
        .sources(queue_id, &[id], None)?
        .pop()
        .ok_or_else(|| ApiError::new("unknownInput", "이미지를 찾을 수 없습니다."))
}
fn latest(slot: &Mutex<Option<Arc<AtomicBool>>>) -> Arc<AtomicBool> {
    let token = Arc::new(AtomicBool::new(false));
    if let Some(old) = lock(slot).replace(token.clone()) {
        old.store(true, Ordering::Release)
    }
    token
}
fn reservation(src: &Source, rules: &Rules) -> u64 {
    let dims = pipeline::dimensions(
        src.item.width,
        src.item.height,
        &rules.resize,
        rules.prevent_upscale,
    )
    .unwrap_or((1, 1));
    cost(src, dims, Some(rules))
}
fn thumb_dimensions(src: &Source, edge: u32) -> AppResult<(u32, u32)> {
    pipeline::dimensions(
        src.item.width,
        src.item.height,
        &Resize::LongEdge { pixels: edge },
        true,
    )
}
fn evaluate(
    src: &Source,
    rules: &Rules,
    cancel: &dyn Fn() -> bool,
) -> AppResult<pipeline::Converted> {
    src.verify()?;
    let mut c = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        pipeline::convert_cancelable(&src.path, rules, cancel)
    }))
    .map_err(|_| ApiError::new("decodePanic", "이미지 처리 중 오류가 발생했습니다."))??;
    c.estimate.id = src.item.id.clone();
    Ok(c)
}
pub(crate) fn estimate(
    budget: &Budget,
    src: &Source,
    rules: &Rules,
    cancel: &dyn Fn() -> bool,
) -> AppResult<Estimate> {
    let _permit = budget.reserve(reservation(src, rules), cancel)?;
    src.verify()?;
    let mut row = pipeline::estimate(&src.path, rules, cancel)?;
    row.id = src.item.id.clone();
    Ok(row)
}
#[tauri::command]
pub async fn estimate_item(
    app: AppHandle,
    queue_id: Id,
    id: Id,
    rules: Rules,
    rev: u64,
) -> AppResult<Value> {
    validate_rules(&rules)?;
    let src = one(&app, &queue_id, id)?;
    let token = latest(&app.state::<Previews>().selected_estimate);
    tauri::async_runtime::spawn_blocking(move || {
        estimate(&app.state::<Jobs>().budget, &src, &rules, &|| {
            token.load(Ordering::Acquire)
        })
        .map(|row| json!({"rev":rev,"row":row}))
    })
    .await
    .map_err(|_| ApiError::new("previewError", "예상 계산이 중단되었습니다."))?
}
#[tauri::command]
pub async fn estimate_items(
    app: AppHandle,
    queue_id: Id,
    ids: Vec<Id>,
    rules: Rules,
    rev: u64,
    on_estimate: Channel<EstimateUpdate>,
) -> AppResult<Value> {
    validate_rules(&rules)?;
    let sources = app.state::<Inputs>().sources(&queue_id, &ids, None)?;
    let token = new_id();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let previews = app.state::<Previews>();
        let mut active = lock(&previews.estimates);
        active.retain(|_, (queue, previous)| {
            if queue == &queue_id {
                previous.store(true, Ordering::Release);
                false
            } else {
                true
            }
        });
        active.insert(token.clone(), (queue_id.clone(), cancel.clone()));
    }
    let estimate_id = token.clone();
    let handle = app.clone();
    handle.state::<Previews>().estimate_workers.spawn(move || {
        let frame = EstimateFrame {
            estimate_id: token.clone(),
            queue_id,
            rev,
            seq: 0,
            rows: Vec::new(),
            estimated_count: 0,
            total_selected: sources.len(),
            sampled_input_bytes: 0,
            sampled_output_bytes: None,
            status: "running".into(),
        };
        let progress = Mutex::new(EstimateProgress {
            frame,
            errors: Vec::new(),
            last: Instant::now(),
        });
        // Held while a frame is sent, so frames arrive in order. A worker that
        // finds it taken leaves its row for the next frame.
        let sender = Mutex::new(());
        let stopped = || cancel.load(Ordering::Acquire);
        let jobs = app.state::<Jobs>();
        let _ = sources.par_iter().try_for_each(|src| {
            while jobs.busy() && !stopped() {
                std::thread::sleep(Duration::from_millis(80))
            }
            if stopped() {
                return Err(());
            }
            let result = estimate(&jobs.budget, src, &rules, &stopped);
            {
                let mut progress = lock(&progress);
                if stopped() {
                    return Err(());
                }
                let EstimateProgress { frame, errors, .. } = &mut *progress;
                record_estimate(frame, errors, &src.item.id, src.item.bytes, result);
            }
            if let Ok(_sending) = sender.try_lock() {
                let update = lock(&progress).take_due();
                if let Some(update) = update
                    && on_estimate.send(update).is_err()
                {
                    cancel.store(true, Ordering::Release);
                    return Err(());
                }
            }
            Ok(())
        });
        let EstimateProgress {
            mut frame, errors, ..
        } = progress.into_inner().unwrap_or_else(|e| e.into_inner());
        frame.seq += 1;
        frame.status = if stopped() { "canceled" } else { "completed" }.into();
        let _ = on_estimate.send(EstimateUpdate { frame, errors });
        lock(&app.state::<Previews>().estimates).remove(&token);
    });
    Ok(json!({"estimateId":estimate_id}))
}

struct EstimateProgress {
    frame: EstimateFrame,
    errors: Vec<ApiError>,
    last: Instant,
}
impl EstimateProgress {
    /// Takes the collected rows once enough time or rows have accumulated.
    fn take_due(&mut self) -> Option<EstimateUpdate> {
        let collected = self.frame.rows.len() + self.errors.len();
        if collected == 0 || (self.last.elapsed() < Duration::from_millis(80) && collected < 128) {
            return None;
        }
        self.frame.seq += 1;
        self.last = Instant::now();
        let rows = std::mem::take(&mut self.frame.rows);
        let mut frame = self.frame.clone();
        frame.rows = rows;
        Some(EstimateUpdate {
            frame,
            errors: std::mem::take(&mut self.errors),
        })
    }
}

#[derive(serde::Serialize)]
pub struct EstimateUpdate {
    #[serde(flatten)]
    frame: EstimateFrame,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    errors: Vec<ApiError>,
}

fn record_estimate(
    frame: &mut EstimateFrame,
    errors: &mut Vec<ApiError>,
    id: &str,
    input_bytes: u64,
    result: AppResult<Estimate>,
) {
    match result {
        Ok(row) => {
            if let Some(n) = row.estimated_bytes
                && matches!(row.predicted.as_str(), "write" | "keepOriginal")
            {
                frame.estimated_count += 1;
                frame.sampled_input_bytes += input_bytes;
                *frame.sampled_output_bytes.get_or_insert(0) += n;
            }
            frame.rows.push(row);
        }
        Err(mut e) => {
            e.item_id = Some(id.to_owned());
            errors.push(e);
        }
    }
}
#[tauri::command]
pub fn cancel_estimate(app: AppHandle, queue_id: Id, estimate_id: Id) -> AppResult<()> {
    if let Some((queue, token)) = lock(&app.state::<Previews>().estimates).get(&estimate_id) {
        if queue != &queue_id {
            return Err(ApiError::new(
                "unknownEstimate",
                "다른 입력 큐의 요청입니다.",
            ));
        }
        token.store(true, Ordering::Release);
    }
    Ok(())
}
#[tauri::command]
pub async fn get_preview(
    app: AppHandle,
    queue_id: Id,
    id: Id,
    rules: Rules,
    rev: u64,
    max_edge: Option<u32>,
) -> AppResult<PreviewResult> {
    validate_rules(&rules)?;
    let src = one(&app, &queue_id, id)?;
    let edge = max_edge.unwrap_or(768).clamp(1, 1536);
    let token = latest(&app.state::<Previews>().selected_preview);
    tauri::async_runtime::spawn_blocking(move || {
        let jobs = app.state::<Jobs>();
        let canceled = || token.load(Ordering::Acquire);
        let previews = app.state::<Previews>();
        let key = BeforeKey {
            id: src.item.id.clone(),
            stamp: src.stamp.clone(),
            edge,
        };
        src.verify()?;
        let known = lock(&previews.comparisons).before(&key);
        let before = if let Some(before) = known {
            before
        } else {
            let size = thumb_dimensions(&src, edge)?;
            let _permit = jobs.budget.reserve(cost(&src, size, None), canceled)?;
            src.verify()?;
            Arc::new(pipeline::thumbnail(&src.path, edge)?)
        };
        let _permit = jobs.budget.reserve(
            reservation(&src, &rules).saturating_add(before.len() as u64),
            canceled,
        )?;
        let c = evaluate(&src, &rules, &canceled)?;
        if canceled() {
            return Err(ApiError::new("canceled", "미리보기를 변경했습니다."));
        }
        let is_final = matches!(c.estimate.predicted.as_str(), "write" | "keepOriginal");
        let after = if c.bytes.is_empty() || c.estimate.predicted == "keepOriginal" {
            before.clone()
        } else {
            Arc::new(displayable(c.bytes, edge)?)
        };
        let _selected = lock(&previews.selected_preview);
        if canceled() {
            return Err(ApiError::new("canceled", "미리보기를 변경했습니다."));
        }
        let [before, after] = previews.cache_comparison(Some(key), before, after, rev)?;
        Ok(PreviewResult {
            rev,
            before,
            after,
            estimate: c.estimate,
            is_final,
        })
    })
    .await
    .map_err(|_| ApiError::new("decodePanic", "이미지 비교를 완료하지 못했습니다."))?
}

/// A result that already fits is shown as its exact encoded bytes; only a
/// larger one is decoded again.
fn displayable(bytes: Vec<u8>, edge: u32) -> AppResult<Vec<u8>> {
    if image_size(&bytes).is_some_and(|(w, h)| w.max(h) <= edge) {
        return Ok(bytes);
    }
    pipeline::thumbnail_bytes(bytes, edge)
}

fn cached_thumbnail(
    cache: &Mutex<Cache>,
    key: String,
    budget: &Budget,
    bytes: u64,
    generate: impl FnOnce() -> AppResult<Vec<u8>>,
) -> Result<Vec<u8>, StatusCode> {
    if let Some(data) = lock(cache).get(&key) {
        return Ok(data);
    }
    let deadline = Instant::now() + Duration::from_millis(150);
    let _permit = loop {
        if let Some(permit) = budget.try_reserve(bytes) {
            break permit;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(15)));
    };
    let data = generate().map_err(|_| StatusCode::NOT_FOUND)?;
    lock(cache)
        .put(key, data.clone())
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(data)
}

enum Resource {
    Ready(Vec<u8>),
    /// A thumbnail that has to be decoded first.
    Missing {
        src: Box<Source>,
        key: String,
    },
}
/// Answers from memory where possible. This never decodes an image.
fn lookup(app: &AppHandle, path: &str) -> Result<Resource, StatusCode> {
    let (kind, id) = path
        .strip_prefix('/')
        .and_then(|p| p.split_once('/'))
        .ok_or(StatusCode::NOT_FOUND)?;
    uuid::Uuid::parse_str(id).map_err(|_| StatusCode::NOT_FOUND)?;
    let previews = app.state::<Previews>();
    match kind {
        "preview" => previews
            .comparison(id)
            .map(Resource::Ready)
            .ok_or(StatusCode::NOT_FOUND),
        "thumb" => {
            let src = app
                .state::<Inputs>()
                .by_id(id)
                .ok_or(StatusCode::NOT_FOUND)?;
            let rev = src.item.thumb.as_ref().ok_or(StatusCode::NOT_FOUND)?.rev;
            let key = format!("{kind}/{id}/{rev}");
            src.verify().map_err(|_| StatusCode::NOT_FOUND)?;
            let cached = lock(&previews.cache).get(&key);
            Ok(match cached {
                Some(bytes) => Resource::Ready(bytes),
                None => Resource::Missing {
                    src: Box::new(src),
                    key,
                },
            })
        }
        _ => Err(StatusCode::NOT_FOUND),
    }
}
fn render_thumbnail(app: &AppHandle, src: &Source, key: String) -> Result<Vec<u8>, StatusCode> {
    let size = thumb_dimensions(src, 160).map_err(|_| StatusCode::NOT_FOUND)?;
    cached_thumbnail(
        &app.state::<Previews>().cache,
        key,
        &app.state::<Jobs>().budget,
        cost(src, size, None),
        || pipeline::thumbnail(&src.path, 160),
    )
}

fn image_mime(bytes: &[u8]) -> &'static str {
    match image::guess_format(bytes) {
        Ok(image::ImageFormat::Jpeg) => "image/jpeg",
        Ok(image::ImageFormat::WebP) => "image/webp",
        _ => "image/png",
    }
}
fn protocol_response(result: Result<Vec<u8>, StatusCode>) -> Response<Vec<u8>> {
    let (status, mime, body) = match result {
        Ok(bytes) => (StatusCode::OK, image_mime(&bytes), bytes),
        Err(status) => (
            status,
            "text/plain",
            status
                .canonical_reason()
                .unwrap_or("Error")
                .as_bytes()
                .to_vec(),
        ),
    };
    Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(body)
        .expect("constant response headers")
}
pub(crate) fn serve(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let allowed = ctx.webview_label() == "main" && request.method() == tauri::http::Method::GET;
    if !allowed {
        responder.respond(protocol_response(Err(StatusCode::NOT_FOUND)));
        return;
    }
    let path = request.uri().path().to_owned();
    // Cached images must not queue behind decodes, and checking a source file
    // must not hold up the window's event loop.
    tauri::async_runtime::spawn_blocking(move || {
        let (src, key) = match isolated(|| lookup(&app, &path)) {
            Ok(Resource::Missing { src, key }) => (src, key),
            Ok(Resource::Ready(bytes)) => {
                responder.respond(protocol_response(Ok(bytes)));
                return;
            }
            Err(status) => {
                responder.respond(protocol_response(Err(status)));
                return;
            }
        };
        let handle = app.clone();
        handle.state::<Previews>().protocol_workers.spawn(move || {
            let result = isolated(|| render_thumbnail(&app, &src, key));
            responder.respond(protocol_response(result));
        });
    });
}
fn isolated<T>(work: impl FnOnce() -> Result<T, StatusCode>) -> Result<T, StatusCode> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
        .unwrap_or(Err(StatusCode::INTERNAL_SERVER_ERROR))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cached_thumbnail_needs_no_permit_and_an_unavailable_miss_times_out() {
        let budget = Budget::new();
        let cache = Mutex::new(Cache::default());
        lock(&cache).put("hit".into(), vec![7]).unwrap();
        assert_eq!(
            cached_thumbnail(&cache, "hit".into(), &budget, u64::MAX, || panic!(
                "cache hit must skip decoding"
            ))
            .unwrap(),
            [7]
        );
        assert_eq!(
            cached_thumbnail(&cache, "miss".into(), &budget, u64::MAX, || panic!(
                "no budget to decode"
            ))
            .unwrap_err(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        let error = protocol_response(Err(StatusCode::NOT_FOUND));
        assert_eq!(error.status(), StatusCode::NOT_FOUND);
        assert_eq!(error.headers()["Content-Type"], "text/plain");
        assert_eq!(error.headers()["X-Content-Type-Options"], "nosniff");
        assert_eq!(
            protocol_response(Ok(vec![7])).headers()["Content-Type"],
            "image/png"
        );
    }

    #[test]
    fn thumbnail_can_wait_for_a_transient_reservation() {
        let cache = Mutex::new(Cache::default());
        let budget = Budget::with_probe(|| 32);
        let held = budget.try_reserve(32).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                drop(held);
            });
            assert_eq!(
                cached_thumbnail(&cache, "later".into(), &budget, 32, || Ok(vec![9])).unwrap(),
                [9]
            );
        });
    }

    #[test]
    fn comparison_images_do_not_consume_the_thumbnail_budget() {
        let previews = Previews::new().unwrap();
        let mut png = Cursor::new(Vec::new());
        image::RgbImage::new(1, 1)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        lock(&previews.cache)
            .put("thumb/sentinel".into(), vec![19])
            .unwrap();
        let mut png = png.into_inner();
        // Only the header is read here. Size each entry like a 1536px RGBA16 comparison.
        png.resize(CACHE_LIMIT / 2 + 1, 0);
        let pair = previews.cache_pair(png.clone(), png, 1).unwrap();
        let mut cache = lock(&previews.cache);
        assert_eq!(cache.bytes, 1);
        assert_eq!(cache.get("thumb/sentinel"), Some(vec![19]));
        drop(cache);
        for reference in pair {
            let id = reference.url.rsplit('/').next().unwrap();
            assert_eq!(previews.comparison(id).unwrap().len(), CACHE_LIMIT / 2 + 1);
        }
    }

    fn encoded(size: u32, format: image::ImageFormat) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        image::RgbImage::new(size, size)
            .write_to(&mut out, format)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn results_that_fit_are_served_unchanged_with_their_own_type() {
        use image::ImageFormat::*;
        for (format, mime) in [
            (Jpeg, "image/jpeg"),
            (WebP, "image/webp"),
            (Png, "image/png"),
        ] {
            let bytes = encoded(40, format);
            let shown = displayable(bytes.clone(), 40).unwrap();
            assert_eq!(shown, bytes, "{format:?}");
            let response = protocol_response(Ok(shown));
            assert_eq!(response.headers()["Content-Type"], mime);
            assert_eq!(response.headers()["Cache-Control"], "no-store");
            let reduced = displayable(bytes, 20).unwrap();
            assert_eq!(image_size(&reduced), Some((20, 20)));
            assert_eq!(image_mime(&reduced), "image/png");
        }
    }

    #[test]
    fn comparisons_reuse_the_original_and_stay_within_their_byte_limit() {
        let previews = Previews::new().unwrap();
        let key = |id: &str, edge| BeforeKey {
            id: id.into(),
            stamp: Stamp {
                key: crate::inputs::fs::FileKey::Object(1, 2),
                len: 3,
                modified: std::time::UNIX_EPOCH,
            },
            edge,
        };
        let image = |bytes: usize| {
            let mut png = encoded(1, image::ImageFormat::Png);
            png.resize(bytes, 0);
            Arc::new(png)
        };
        let add = |id: &str, before: &Arc<Vec<u8>>, after: usize| {
            previews
                .cache_comparison(Some(key(id, 768)), before.clone(), image(after), 1)
                .unwrap()
        };
        let mib = 1 << 20;
        let original = image(20 * mib);
        // One shared original counts once: 20 + 5 x 4 MiB fits.
        for _ in 0..5 {
            add("a", &original, 4 * mib);
        }
        assert_eq!(lock(&previews.comparisons).0.len(), 5);
        let found = lock(&previews.comparisons).before(&key("a", 768)).unwrap();
        assert!(Arc::ptr_eq(&found, &original));
        assert!(
            lock(&previews.comparisons)
                .before(&key("a", 1536))
                .is_none()
        );
        let mut changed = key("a", 768);
        changed.stamp.len += 1;
        assert!(lock(&previews.comparisons).before(&changed).is_none());

        add("b", &image(20 * mib), 4 * mib);
        let kept = lock(&previews.comparisons);
        assert!(kept.bytes() <= COMPARISON_BYTE_LIMIT);
        assert!(kept.0.len() < 6 && kept.before(&key("b", 768)).is_some());
        drop(kept);
        // The pair on screen is never evicted, however large it is.
        let shown = add("c", &image(30 * mib), 30 * mib);
        assert_eq!(lock(&previews.comparisons).0.len(), 1);
        for reference in shown {
            let id = reference.url.rsplit('/').next().unwrap();
            assert_eq!(previews.comparison(id).unwrap().len(), 30 * mib);
        }
    }

    #[test]
    fn due_estimate_frames_take_their_rows_exactly_once() {
        let mut progress = EstimateProgress {
            frame: serde_json::from_value(json!({
                "estimateId":"estimate","queueId":"queue","rev":1,"seq":0,"rows":[],
                "estimatedCount":0,"totalSelected":200,"sampledInputBytes":0,
                "sampledOutputBytes":null,"status":"running"
            }))
            .unwrap(),
            errors: Vec::new(),
            last: Instant::now(),
        };
        assert!(progress.take_due().is_none());
        let add = |progress: &mut EstimateProgress| {
            let row = Estimate {
                predicted: "write".into(),
                estimated_bytes: Some(2),
                ..Default::default()
            };
            record_estimate(&mut progress.frame, &mut progress.errors, "id", 5, Ok(row));
        };
        for _ in 0..128 {
            add(&mut progress);
        }
        let update = progress.take_due().unwrap();
        assert_eq!((update.frame.seq, update.frame.rows.len()), (1, 128));
        assert!(progress.frame.rows.is_empty() && progress.take_due().is_none());
        add(&mut progress);
        progress.last = Instant::now() - Duration::from_millis(81);
        let update = progress.take_due().unwrap();
        assert_eq!((update.frame.seq, update.frame.rows.len()), (2, 1));
        assert_eq!(update.frame.sampled_input_bytes, 129 * 5);
    }

    #[test]
    fn batch_estimate_errors_retain_the_item_code_and_message() {
        let mut frame: EstimateFrame = serde_json::from_value(json!({
            "estimateId":"estimate","queueId":"queue","rev":1,"seq":1,"rows":[],
            "estimatedCount":0,"totalSelected":2,"sampledInputBytes":0,"sampledOutputBytes":null,
            "status":"completed"
        }))
        .unwrap();
        let mut errors = Vec::new();
        record_estimate(
            &mut frame,
            &mut errors,
            "bad",
            123,
            Err(ApiError::new("memoryLimit", "메모리 부족")),
        );
        record_estimate(
            &mut frame,
            &mut errors,
            "good",
            50,
            Ok(Estimate {
                id: "good".into(),
                estimated_bytes: Some(32),
                predicted: "write".into(),
                ..Default::default()
            }),
        );
        let value = serde_json::to_value(EstimateUpdate { frame, errors }).unwrap();
        assert_eq!(value["errors"][0]["code"], "memoryLimit");
        assert_eq!(value["errors"][0]["itemId"], "bad");
        assert_eq!(value["errors"][0]["message"], "메모리 부족");
        assert_eq!(value["rows"].as_array().unwrap().len(), 1);
        assert_eq!(value["rows"][0]["predicted"], "write");
        assert_eq!(value["sampledInputBytes"], 50);
        assert_eq!(value["estimatedCount"], 1);
    }
}
