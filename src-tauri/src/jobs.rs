use crate::{
    inputs::{Inputs, Source},
    model::*,
    output::{self, Targets},
    pipeline,
    storage::validate_rules,
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    panic::{self, AssertUnwindSafe},
    path::PathBuf,
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State as Managed, ipc::Channel};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

#[cfg(test)]
mod tests;

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

mod memory;
pub(crate) use memory::{Budget, cost};
#[cfg(test)]
mod p6_tests;

pub(crate) struct Plan {
    queue_id: Id,
    queue_revision: u64,
    sources: Vec<Source>,
    rules: Rules,
    dest: Destination,
    root: PathBuf,
    targets: Targets,
    row_errors: HashMap<(usize, PathBuf), ApiError>,
    needs_approval: bool,
    approval_paths: Vec<String>,
}
struct RunState {
    state: JobState,
    rows: Vec<Row>,
    pending: VecDeque<usize>,
    dirty: BTreeSet<usize>,
    in_flight: usize,
    seq: u64,
    ack: u64,
    /// Totals of the finished rows, updated with each row.
    totals: Summary,
    /// A cancel request is still recording its rows in the queue. The job must
    /// not look finished before the queue shows the result.
    recording: bool,
}
impl RunState {
    fn set_row(&mut self, i: usize, row: Row) {
        tally(&mut self.totals, &self.rows[i], false);
        tally(&mut self.totals, &row, true);
        self.rows[i] = row;
        self.dirty.insert(i);
    }
}
/// Marks the app as busy until the progress stream ends, however it ends.
struct Active(Arc<AtomicUsize>);
impl Active {
    fn new(count: &Arc<AtomicUsize>) -> Self {
        count.fetch_add(1, Ordering::AcqRel);
        Self(count.clone())
    }
}
impl Drop for Active {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}
const FRAME_INTERVAL: Duration = Duration::from_millis(80);
pub(crate) struct Job {
    id: Id,
    plan: Arc<Plan>,
    state: Mutex<RunState>,
    wake: Condvar,
    commit_gate: Mutex<()>,
    cancel: AtomicBool,
    started: Instant,
}
#[derive(Default)]
struct Registry {
    plans: HashMap<Id, Arc<Plan>>,
    approvals: HashMap<Id, (Id, Instant)>,
    jobs: HashMap<Id, Arc<Job>>,
    requests: HashMap<Id, (Id, Id)>,
}
pub struct Jobs {
    registry: Mutex<Registry>,
    pool: rayon::ThreadPool,
    pub(crate) budget: Budget,
    active: Arc<AtomicUsize>,
}
impl Jobs {
    pub fn new() -> Result<Self, rayon::ThreadPoolBuildError> {
        let cores = std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1);
        Ok(Self {
            pool: rayon::ThreadPoolBuilder::new()
                .num_threads(cores.saturating_sub(1).clamp(1, 8))
                .thread_name(|n| format!("image-batch-{n}"))
                .build()?,
            registry: Mutex::default(),
            budget: Budget::new(),
            active: Arc::default(),
        })
    }
    pub fn busy(&self) -> bool {
        self.active.load(Ordering::Acquire) > 0
    }
    pub(crate) fn cancel_all(&self, inputs: &Inputs) {
        let jobs: Vec<_> = lock(&self.registry).jobs.values().cloned().collect();
        for job in jobs {
            let _ = control(&job, inputs, "cancel");
        }
        self.budget.wake_waiters();
    }
    fn job(&self, id: &str) -> AppResult<Arc<Job>> {
        lock(&self.registry)
            .jobs
            .get(id)
            .cloned()
            .ok_or_else(|| ApiError::new("unknownJob", "작업을 찾을 수 없습니다."))
    }
}
fn state(name: &str) -> JobState {
    JobState {
        state: name.into(),
        reason: None,
    }
}
fn record_block(current: &mut JobState, code: String) {
    // In-flight workers can report other failures after manual recovery became mandatory.
    if current.reason.as_deref() == Some("recoveryRequired") {
        return;
    }
    let reason = if code == "journalVersionUnsupported" {
        "recoveryRequired".into()
    } else {
        code
    };
    *current = JobState {
        state: "blocked".into(),
        reason: Some(reason),
    };
}

fn waiting(source: &Source) -> Row {
    Row {
        id: source.item.id.clone(),
        outcome: "queued".into(),
        input_bytes: source.item.bytes,
        ..Default::default()
    }
}
fn format_for<'a>(src: &'a Source, rules: &'a Rules) -> &'a str {
    if rules.format == "source" {
        &src.item.format
    } else {
        &rules.format
    }
}

fn planned_name(
    src: &Source,
    rules: &Rules,
    dest: &Destination,
    dim: (u32, u32),
    index: usize,
) -> AppResult<String> {
    output::name(
        &dest.pattern,
        src,
        dim.0,
        dim.1,
        index + 1,
        format_for(src, rules),
    )
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| ApiError::new("storage", "작업이 중단되었습니다."))?
}

#[tauri::command]
pub async fn plan_batch(
    app: AppHandle,
    queue_id: Id,
    expected_revision: u64,
    ids: Vec<Id>,
    rules: Rules,
    destination: Destination,
) -> AppResult<BatchPlan> {
    blocking(move || {
        let journal = app.state::<output::Journal>();
        journal.check_version()?;
        validate_rules(&rules)?;
        if ids.is_empty() || ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
            return Err(ApiError::new(
                "invalidSelection",
                "변환할 항목을 중복 없이 선택하세요.",
            ));
        }
        let inputs = app.state::<Inputs>();
        let sources = inputs.sources(&queue_id, &ids, Some(expected_revision))?;
        let root = if destination.replace_source {
            sources[0].root.clone()
        } else {
            match inputs.output_dir(&queue_id, &destination) {
                Err(e) if destination.folder_id.is_none() && destination.folder_path.is_none() => {
                    let saved = app
                        .state::<crate::storage::Storage>()
                        .settings()?
                        .default_output_folder;
                    let Some(saved) = saved else { return Err(e) };
                    let mut fallback = destination.clone();
                    fallback.folder_path = Some(saved);
                    inputs.output_dir(&queue_id, &fallback)?
                }
                result => result?,
            }
        };
        let targets = Targets::new(
            root.clone(),
            destination.clone(),
            &inputs.all_sources(),
            journal.inner().clone(),
        )?;
        let (plan, view) = build_plan(
            queue_id,
            expected_revision,
            sources,
            rules,
            destination,
            root,
            targets,
        )?;
        let jobs = app.state::<Jobs>();
        let mut registry = lock(&jobs.registry);
        registry.plans.retain(|_, p| p.queue_id != plan.queue_id);
        registry
            .approvals
            .retain(|_, (_, when)| when.elapsed() < Duration::from_secs(300));
        registry.plans.insert(view.plan_id.clone(), plan);
        Ok(view)
    })
    .await
}

fn build_plan(
    queue_id: Id,
    expected_revision: u64,
    sources: Vec<Source>,
    rules: Rules,
    destination: Destination,
    root: PathBuf,
    mut targets: Targets,
) -> AppResult<(Arc<Plan>, BatchPlan)> {
    let mut conflicts = Vec::new();
    let mut conflict_keys = BTreeSet::new();
    let mut planned_paths = BTreeSet::new();
    let mut row_errors = HashMap::new();
    let mut warnings = Vec::new();
    let mut examples = Vec::new();
    for (i, src) in sources.iter().enumerate() {
        let dim = match pipeline::dimensions(
            src.item.width,
            src.item.height,
            &rules.resize,
            rules.prevent_upscale,
        ) {
            Ok(dim) => dim,
            Err(e) if e.code == "holdCrop" => {
                warnings.push(format!("{} · {}", src.item.display_name, e.message));
                continue;
            }
            Err(e) => return Err(e),
        };
        let sizes = std::iter::once(dim).chain(pipeline::shrink_sizes(
            dim,
            &rules,
            format_for(src, &rules),
        ));
        let mut filenames = BTreeSet::new();
        let mut candidate_paths = BTreeSet::new();
        for (n, size) in sizes.enumerate() {
            let name = match planned_name(src, &rules, &destination, size, i) {
                Ok(name) => name,
                Err(e) => {
                    warnings.push(format!("{} · {}", src.item.display_name, e.message));
                    continue;
                }
            };
            let name_key = output::path_key(std::path::Path::new(&name));
            if !filenames.insert(name_key.clone()) {
                continue;
            }
            let inspected = targets
                .path(src, &name)
                .and_then(|path| targets.inspect(src, &name).map(|exists| (path, exists)));
            let (path, exists) = match inspected {
                Ok(candidate) => candidate,
                Err(e) => {
                    warnings.push(format!(
                        "{} · {} · {}",
                        src.item.display_name, name, e.message
                    ));
                    row_errors.insert((i, name_key), e);
                    continue;
                }
            };
            let key = output::path_key(&path);
            if !candidate_paths.insert(key.clone()) {
                continue;
            }
            let display = crate::inputs::fs::display(&path);
            if !planned_paths.insert(key.clone()) {
                warnings.push(format!(
                    "{} · {}",
                    crate::inputs::error("outputConflict").message,
                    display
                ));
            }
            if exists && conflict_keys.insert(key) {
                conflicts.push(display.clone());
            }
            if n == 0 && examples.len() < 3 {
                examples.push(display);
            }
        }
    }
    targets.end_inspection();
    let plan_id = new_id();
    let view = BatchPlan {
        plan_id,
        target_count: sources.len(),
        output_folder_display: crate::inputs::fs::display(&root),
        requires_replace_approval: destination.replace_source && !conflicts.is_empty(),
        requires_overwrite_confirm: destination.collision == "overwrite" && !conflicts.is_empty(),
        conflicts,
        warnings,
        examples,
    };
    let plan = Arc::new(Plan {
        queue_id,
        queue_revision: expected_revision,
        sources,
        rules,
        dest: destination,
        root,
        targets,
        row_errors,
        needs_approval: view.requires_replace_approval || view.requires_overwrite_confirm,
        approval_paths: view.conflicts.clone(),
    });
    Ok((plan, view))
}
#[cfg(any(windows, test))]
fn locale_for_language_id(id: u16) -> &'static str {
    match id {
        0x0412 => "ko",
        0x0411 => "ja",
        _ if id & 0x03ff == 0x04 => "zh-CN",
        _ => "en",
    }
}

fn system_locale() -> &'static str {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        // This Windows API takes no pointers and returns the user's UI language ID.
        locale_for_language_id(unsafe { GetUserDefaultUILanguage() })
    }
    #[cfg(not(windows))]
    {
        "en"
    }
}

fn dialog_locale(app: &AppHandle) -> String {
    app.state::<crate::storage::Storage>()
        .settings()
        .ok()
        .and_then(|settings| settings.locale)
        .unwrap_or_else(|| system_locale().to_owned())
}

fn replace_prompt(
    locale: &str,
    original: bool,
    files: usize,
    dirs: usize,
) -> (&'static str, String) {
    match locale {
        "en" => {
            let scope = if original {
                "source files"
            } else {
                "output files"
            };
            (
                "Confirm replacement",
                format!("Replace {files} {scope} in {dirs} folders? This cannot be undone."),
            )
        }
        "ja" => {
            let scope = if original {
                "元ファイル"
            } else {
                "出力ファイル"
            };
            (
                "ファイル置換の確認",
                format!(
                    "{dirs} 個のフォルダーにある {files} 件の{scope}を置き換えますか？ この操作は取り消せません。"
                ),
            )
        }
        "zh-CN" => {
            let scope = if original {
                "源文件"
            } else {
                "输出文件"
            };
            (
                "确认替换文件",
                format!("替换 {dirs} 个文件夹中的 {files} 个{scope}？此操作无法撤销。"),
            )
        }
        _ => {
            let scope = if original {
                "입력 원본"
            } else {
                "출력 파일"
            };
            (
                "파일 교체 확인",
                format!(
                    "{dirs}개 폴더의 {scope} {files}개를 교체하시겠습니까? 이 작업은 되돌릴 수 없습니다."
                ),
            )
        }
    }
}

#[tauri::command]
pub async fn confirm_replace(app: AppHandle, plan_id: Id) -> AppResult<Option<Value>> {
    blocking(move || {
        let jobs = app.state::<Jobs>();
        let plan = lock(&jobs.registry)
            .plans
            .get(&plan_id)
            .cloned()
            .ok_or_else(|| ApiError::new("unknownPlan", "실행 계획이 만료되었습니다."))?;
        if !plan.needs_approval {
            return Ok(None);
        }
        let folders: BTreeSet<_> = plan
            .approval_paths
            .iter()
            .filter_map(|p| std::path::Path::new(p).parent())
            .collect();
        let examples = plan
            .approval_paths
            .iter()
            .take(5)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n");
        let (title, prompt) = replace_prompt(
            dialog_locale(&app).as_str(),
            plan.dest.replace_source,
            plan.approval_paths.len(),
            folders.len(),
        );
        if !app
            .dialog()
            .message(format!("{prompt}\n{examples}"))
            .title(title)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
        {
            return Ok(None);
        }
        let token = new_id();
        lock(&jobs.registry)
            .approvals
            .insert(token.clone(), (plan_id, Instant::now()));
        Ok(Some(json!({"approvalId":token})))
    })
    .await
}

/// Adds a finished row to the totals, or takes it out again before a retry.
fn tally(totals: &mut Summary, row: &Row, add: bool) {
    let count = match row.outcome.as_str() {
        "written" => &mut totals.written,
        "keptOriginal" => &mut totals.kept_original,
        "skipped" => &mut totals.skipped,
        "failed" => &mut totals.failed,
        "canceled" => &mut totals.canceled,
        _ => return,
    };
    let (output, input) = row.output_bytes.map_or((0, 0), |n| (n, row.input_bytes));
    if add {
        *count += 1;
        totals.output_bytes += output;
        totals.input_bytes_with_output += input;
    } else {
        *count -= 1;
        totals.output_bytes -= output;
        totals.input_bytes_with_output -= input;
    }
}
fn summary(totals: &Summary, elapsed: Duration) -> Summary {
    let done = totals.written + totals.kept_original + totals.skipped + totals.failed;
    Summary {
        elapsed_ms: elapsed.as_millis() as u64,
        items_per_second: done as f64 / elapsed.as_secs_f64().max(0.001),
        ..totals.clone()
    }
}
fn terminal(state: &str) -> bool {
    matches!(state, "completed" | "canceled")
}
impl Job {
    fn new(id: Id, plan: Arc<Plan>, rows: Vec<Row>, pending: VecDeque<usize>) -> Self {
        let mut totals = Summary {
            total: rows.len(),
            ..Default::default()
        };
        for row in &rows {
            tally(&mut totals, row, true);
        }
        Self {
            id,
            plan,
            state: Mutex::new(RunState {
                state: state("running"),
                dirty: (0..rows.len()).collect(),
                rows,
                pending,
                in_flight: 0,
                seq: 0,
                ack: 0,
                totals,
                recording: false,
            }),
            wake: Condvar::new(),
            commit_gate: Mutex::default(),
            cancel: AtomicBool::new(false),
            started: Instant::now(),
        }
    }
    fn settle(&self, s: &mut RunState) {
        if s.in_flight == 0 && !s.recording {
            if self.cancel.load(Ordering::Acquire) {
                s.state = state("canceled")
            } else if s.pending.is_empty() {
                s.state = state("completed")
            } else if s.state.state == "pausing" {
                s.state = state("paused")
            }
        }
        self.wake.notify_all();
    }
    fn take(&self) -> Option<usize> {
        let mut s = lock(&self.state);
        loop {
            if terminal(&s.state.state) || self.cancel.load(Ordering::Acquire) {
                return None;
            }
            if s.state.state == "running" {
                if let Some(i) = s.pending.pop_front() {
                    s.in_flight += 1;
                    s.rows[i].outcome = "working".into();
                    s.dirty.insert(i);
                    return Some(i);
                }
                if s.in_flight == 0 {
                    return None;
                }
            }
            s = self.wake.wait(s).unwrap_or_else(|e| e.into_inner());
        }
    }
    fn compute(&self, budget: &Budget, i: usize, approved: bool) -> AppResult<Row> {
        let p = &self.plan;
        let src = &p.sources[i];
        src.verify()?;
        let dim = pipeline::dimensions(
            src.item.width,
            src.item.height,
            &p.rules.resize,
            p.rules.prevent_upscale,
        )?;
        let canceled = || self.cancel.load(Ordering::Acquire);
        let _permit = budget.reserve(cost(src, dim, Some(&p.rules)), canceled)?;
        let c = pipeline::convert_cancelable(&src.path, &p.rules, &canceled)?;
        let e = c.estimate;
        let mut r = Row {
            width: Some(e.width),
            height: Some(e.height),
            min_tried_bytes: c.min_tried_bytes,
            ..waiting(src)
        };
        if !matches!(e.predicted.as_str(), "write" | "keepOriginal") {
            r.outcome = if matches!(e.predicted.as_str(), "skipGrowth" | "holdCrop") {
                "skipped"
            } else {
                "failed"
            }
            .into();
            r.reason = Some(if e.predicted == "skipGrowth" {
                "noSavings".into()
            } else {
                e.predicted
            });
            return Ok(r);
        }
        let filename = output::name(
            &p.dest.pattern,
            src,
            e.width,
            e.height,
            i + 1,
            &e.output_format,
        )?;
        if let Some(e) = p
            .row_errors
            .get(&(i, output::path_key(std::path::Path::new(&filename))))
        {
            // Transient destination availability is checked again by write. A file without
            // a successful preflight stamp can never be overwritten, even after a resume.
            if e.code != "destinationUnavailable" {
                return Err(e.clone());
            }
        }
        // Writing and flushing can take long, so a cancel request never waits for it.
        let staged = p.targets.stage(src, &filename, &c.bytes)?;
        // Serialize the commit boundary with cancel so completed writes always count.
        let _gate = lock(&self.commit_gate);
        if canceled() {
            return Err(ApiError::new("canceled", "작업이 취소되었습니다."));
        }
        match p.targets.commit(src, staged, &c.bytes, approved)? {
            None => {
                r.outcome = "skipped".into();
                r.reason = Some("collision".into());
            }
            Some(path) => {
                r.outcome = if e.predicted == "keepOriginal" {
                    "keptOriginal"
                } else {
                    "written"
                }
                .into();
                r.output_id = Some(new_id());
                r.output_name = path.file_name().map(|v| v.to_string_lossy().into_owned());
                r.output_path = Some(path.display().to_string());
                r.output_bytes = Some(c.bytes.len() as u64);
            }
        };
        Ok(r)
    }
    fn worker(&self, budget: &Budget, inputs: &Inputs, approved: bool) {
        while let Some(i) = self.take() {
            let result =
                panic::catch_unwind(AssertUnwindSafe(|| self.compute(budget, i, approved)))
                    .unwrap_or_else(|_| {
                        Err(ApiError::new(
                            "decodePanic",
                            "이미지 처리 중 오류가 발생했습니다.",
                        ))
                    });
            let src = &self.plan.sources[i];
            let row = match result {
                Ok(r) => r,
                Err(e)
                    if matches!(
                        e.code.as_str(),
                        "diskFull"
                            | "destinationUnavailable"
                            | "recoveryRequired"
                            | "journalVersionUnsupported"
                    ) =>
                {
                    let mut s = lock(&self.state);
                    if !self.cancel.load(Ordering::Acquire) {
                        record_block(&mut s.state, e.code);
                        s.pending.push_back(i);
                        s.set_row(i, waiting(src));
                        s.in_flight -= 1;
                        self.settle(&mut s);
                        continue;
                    }
                    Row {
                        outcome: "canceled".into(),
                        reason: Some("canceled".into()),
                        ..waiting(src)
                    }
                }
                Err(e) => Row {
                    outcome: match e.code.as_str() {
                        "canceled" => "canceled",
                        "holdCrop" => "skipped",
                        _ => "failed",
                    }
                    .into(),
                    reason: Some(e.code),
                    ..waiting(src)
                },
            };
            if panic::catch_unwind(AssertUnwindSafe(|| {
                inputs.apply(&self.plan.queue_id, &row, format_for(src, &self.plan.rules));
            }))
            .is_err()
            {
                // The output may already be committed. Keep its authoritative row.
                eprintln!("KiloFit: queue refresh interrupted after processing an item");
            }
            let mut s = lock(&self.state);
            s.in_flight -= 1;
            s.set_row(i, row);
            self.settle(&mut s);
        }
    }
    /// Waits for the next frame worth sending. A running job sends at most one
    /// per interval and only after the UI has handled the previous one; a
    /// finished job drains at once.
    fn next_frame(
        &self,
        published: Option<&JobState>,
        last: Option<Instant>,
    ) -> MutexGuard<'_, RunState> {
        let mut s = lock(&self.state);
        loop {
            if terminal(&s.state.state) {
                return s;
            }
            let ready = published != Some(&s.state) || (!s.dirty.is_empty() && s.ack >= s.seq);
            let pause = last.map_or(Duration::ZERO, |at| {
                FRAME_INTERVAL.saturating_sub(at.elapsed())
            });
            s = if !ready {
                self.wake.wait(s).unwrap_or_else(|e| e.into_inner())
            } else if pause.is_zero() {
                return s;
            } else {
                self.wake
                    .wait_timeout(s, pause)
                    .unwrap_or_else(|e| e.into_inner())
                    .0
            };
        }
    }
    fn stream(&self, channel: Channel<Frame>, active: Active, budget: &Budget, inputs: &Inputs) {
        let mut published_state = None;
        let mut last = None;
        loop {
            let mut s = self.next_frame(published_state.as_ref(), last);
            last = Some(Instant::now());
            let done = terminal(&s.state.state);
            let n = s.dirty.len().min(128);
            let ids = (0..n)
                .filter_map(|_| s.dirty.pop_first())
                .collect::<Vec<_>>();
            s.seq += 1;
            published_state = Some(s.state.clone());
            let final_frame = done && s.dirty.is_empty();
            let frame = Frame {
                v: 1,
                job_id: self.id.clone(),
                seq: s.seq,
                state: if done && !final_frame {
                    if self.cancel.load(Ordering::Acquire) {
                        "canceling".into()
                    } else {
                        "running".into()
                    }
                } else {
                    s.state.state.clone()
                },
                reason: s.state.reason.clone(),
                summary: summary(&s.totals, self.started.elapsed()),
                rows: ids.into_iter().map(|i| s.rows[i].clone()).collect(),
                needs_refresh: !s.dirty.is_empty(),
            };
            drop(s);
            if final_frame {
                // The UI may start new work as soon as it sees this frame.
                drop(active);
                let _ = channel.send(frame);
                return;
            }
            if channel.send(frame).is_err() {
                let _ = control(self, inputs, "cancel");
                budget.wake_waiters();
                let state = lock(&self.state);
                drop(
                    self.wake
                        .wait_while(state, |s| !terminal(&s.state.state))
                        .unwrap_or_else(|e| e.into_inner()),
                );
                return;
            }
        }
    }
}

#[derive(Clone, Copy)]
enum Mode {
    Start,
    Retry { confirmed: bool },
}
fn launch(app: AppHandle, job: Arc<Job>, approved: bool, channel: Channel<Frame>, active: Active) {
    let jobs = app.state::<Jobs>();
    for _ in 0..jobs.pool.current_num_threads().min(job.plan.sources.len()) {
        let app = app.clone();
        let job = job.clone();
        jobs.pool.spawn(move || {
            job.worker(
                &app.state::<Jobs>().budget,
                &app.state::<Inputs>(),
                approved,
            )
        });
    }
    std::thread::spawn(move || {
        job.stream(
            channel,
            active,
            &app.state::<Jobs>().budget,
            &app.state::<Inputs>(),
        );
    });
}
fn begin(
    app: &AppHandle,
    key: Id,
    request: Id,
    approval: Option<Id>,
    selection: &[Id],
    mode: Mode,
    channel: Channel<Frame>,
) -> AppResult<Value> {
    let jobs = app.state::<Jobs>();
    let mut reg = lock(&jobs.registry);
    if let Some((old, id)) = reg.requests.get(&request) {
        return if old == &key {
            Ok(json!({"jobId":id}))
        } else {
            Err(ApiError::new(
                "requestConflict",
                "이미 사용된 실행 요청입니다.",
            ))
        };
    }
    if reg
        .jobs
        .values()
        .any(|j| !terminal(&lock(&j.state).state.state))
    {
        return Err(ApiError::new("jobBusy", "진행 중인 작업을 먼저 마치세요."));
    }
    let (plan, rows, pending, approved) = match mode {
        Mode::Start => {
            let plan = reg
                .plans
                .get(&key)
                .cloned()
                .ok_or_else(|| ApiError::new("unknownPlan", "실행 계획이 만료되었습니다."))?;
            let ids: Vec<_> = plan.sources.iter().map(|s| s.item.id.clone()).collect();
            app.state::<Inputs>()
                .sources(&plan.queue_id, &ids, Some(plan.queue_revision))?;
            let valid = approval
                .and_then(|t| reg.approvals.remove(&t))
                .is_some_and(|(p, when)| p == key && when.elapsed() < Duration::from_secs(300));
            if plan.needs_approval && !valid {
                return Err(ApiError::new(
                    "approvalRequired",
                    "파일 교체 확인이 필요합니다.",
                ));
            }
            reg.plans.remove(&key);
            let rows = plan.sources.iter().map(waiting).collect();
            let pending = (0..plan.sources.len()).collect();
            (plan, rows, pending, valid)
        }
        Mode::Retry { confirmed } => {
            let old = reg
                .jobs
                .get(&key)
                .cloned()
                .ok_or_else(|| ApiError::new("unknownJob", "작업을 찾을 수 없습니다."))?;
            if old.plan.needs_approval && !confirmed {
                return Err(ApiError::new(
                    "approvalRequired",
                    "파일 교체를 위해 새 계획을 확인하세요.",
                ));
            }
            let mut rows = lock(&old.state).rows.clone();
            let mut pending = VecDeque::new();
            let wanted: BTreeSet<_> = selection.iter().collect();
            for (i, r) in rows.iter_mut().enumerate() {
                if r.outcome == "failed" && (wanted.is_empty() || wanted.contains(&r.id)) {
                    *r = waiting(&old.plan.sources[i]);
                    pending.push_back(i);
                }
            }
            if pending.is_empty() || (!wanted.is_empty() && pending.len() != wanted.len()) {
                return Err(ApiError::new(
                    "invalidSelection",
                    "실패한 항목만 다시 실행할 수 있습니다.",
                ));
            }
            let retry_ids = pending
                .iter()
                .map(|&i| rows[i].id.clone())
                .collect::<Vec<_>>();
            app.state::<Inputs>()
                .sources(&old.plan.queue_id, &retry_ids, None)?;
            (old.plan.clone(), rows, pending, confirmed)
        }
    };
    let id = new_id();
    let job = Arc::new(Job::new(id.clone(), plan, rows, pending));
    if reg.jobs.len() >= 20
        && let Some(oldest) = reg
            .jobs
            .values()
            .filter(|j| terminal(&lock(&j.state).state.state))
            .min_by_key(|j| j.started)
            .map(|j| j.id.clone())
    {
        reg.jobs.remove(&oldest);
        reg.requests.retain(|_, (_, id)| id != &oldest);
    }
    reg.requests.insert(request, (key, id.clone()));
    reg.jobs.insert(id.clone(), job.clone());
    let active = Active::new(&jobs.active);
    drop(reg);
    launch(app.clone(), job, approved, channel, active);
    Ok(json!({"jobId":id}))
}
#[tauri::command]
pub async fn start_batch(
    app: AppHandle,
    plan_id: Id,
    request_id: Id,
    approval_id: Option<Id>,
    on_progress: Channel<Frame>,
) -> AppResult<Value> {
    begin(
        &app,
        plan_id,
        request_id,
        approval_id,
        &[],
        Mode::Start,
        on_progress,
    )
}
#[tauri::command]
pub async fn retry_failed(
    app: AppHandle,
    job_id: Id,
    ids: Vec<Id>,
    request_id: Id,
    on_progress: Channel<Frame>,
) -> AppResult<Value> {
    blocking(move || {
        let old = app.state::<Jobs>().job(&job_id)?;
        let confirmed = old.plan.needs_approval;
        if confirmed {
            let (title, prompt) = match dialog_locale(&app).as_str() {
                "en" => (
                    "Confirm retry",
                    "Retry failed items? Existing files may be replaced.",
                ),
                "ja" => (
                    "再実行の確認",
                    "失敗した項目を再実行しますか？ 既存のファイルが置き換えられる場合があります。",
                ),
                "zh-CN" => ("确认重试", "要重试失败的项目吗？现有文件可能会被替换。"),
                _ => (
                    "다시 실행 확인",
                    "실패한 항목을 다시 실행하며 기존 파일을 교체할 수 있습니다. 계속하시겠습니까?",
                ),
            };
            if !app
                .dialog()
                .message(format!("{prompt}\n{}", old.plan.root.display()))
                .title(title)
                .buttons(MessageDialogButtons::OkCancel)
                .blocking_show()
            {
                return Err(ApiError::new("canceled", "작업이 취소되었습니다."));
            }
        }
        begin(
            &app,
            job_id,
            request_id,
            None,
            &ids,
            Mode::Retry { confirmed },
            on_progress,
        )
    })
    .await
}
#[tauri::command]
pub async fn control_job(app: AppHandle, job_id: Id, action: String) -> AppResult<JobState> {
    blocking(move || {
        let jobs = app.state::<Jobs>();
        let job = jobs.job(&job_id)?;
        let state = control(&job, &app.state::<Inputs>(), &action);
        if action == "cancel" {
            jobs.budget.wake_waiters();
        }
        state
    })
    .await
}
fn cancel(job: &Job, inputs: &Inputs) -> JobState {
    let rows: Vec<(usize, Row)> = {
        // Every commit either finished before this point or sees the flag.
        let _commit = lock(&job.commit_gate);
        let mut s = lock(&job.state);
        if terminal(&s.state.state) || s.recording {
            return s.state.clone();
        }
        job.cancel.store(true, Ordering::Release);
        s.state = state("canceling");
        s.recording = true;
        std::mem::take(&mut s.pending)
            .into_iter()
            .map(|i| {
                let row = Row {
                    outcome: "canceled".into(),
                    ..s.rows[i].clone()
                };
                s.set_row(i, row.clone());
                (i, row)
            })
            .collect()
    };
    // Workers stop now instead of after thousands of queue updates.
    job.wake.notify_all();
    inputs.apply_many(
        &job.plan.queue_id,
        rows.iter().map(|(i, row)| {
            let source = &job.plan.sources[*i];
            (row, format_for(source, &job.plan.rules))
        }),
    );
    let mut s = lock(&job.state);
    s.recording = false;
    job.settle(&mut s);
    s.state.clone()
}
fn control(job: &Job, inputs: &Inputs, action: &str) -> AppResult<JobState> {
    if action == "cancel" {
        return Ok(cancel(job, inputs));
    }
    let mut s = lock(&job.state);
    if terminal(&s.state.state) {
        return Ok(s.state.clone());
    }
    match action {
        "pause" if s.state.state == "running" => s.state = state("pausing"),
        "resume" if s.state.reason.as_deref() == Some("recoveryRequired") => {
            return Err(ApiError::new(
                "recoveryRequired",
                "기존 파일과 백업을 확인한 뒤 취소하고 새 실행 계획을 만드세요.",
            ));
        }
        "resume" if matches!(s.state.state.as_str(), "paused" | "pausing" | "blocked") => {
            s.state = state("running")
        }
        "pause" | "resume" => {}
        _ => {
            return Err(ApiError::new(
                "invalidAction",
                "지원하지 않는 작업 명령입니다.",
            ));
        }
    };
    job.settle(&mut s);
    Ok(s.state.clone())
}
#[tauri::command]
pub fn ack_progress(jobs: Managed<'_, Jobs>, job_id: Id, seq: u64) -> AppResult<()> {
    let j = jobs.job(&job_id)?;
    let mut s = lock(&j.state);
    if seq > s.seq {
        return Err(ApiError::new("invalidSequence", "잘못된 진행 번호입니다."));
    }
    s.ack = s.ack.max(seq);
    j.wake.notify_all();
    Ok(())
}
#[tauri::command]
pub async fn open_output_folder(
    app: AppHandle,
    job_id: Option<Id>,
    fallback_path: Option<String>,
) -> AppResult<()> {
    blocking(move || {
        let path = if let Some(id) = job_id {
            app.state::<Jobs>().job(&id)?.plan.root.clone()
        } else {
            let p = PathBuf::from(
                fallback_path
                    .ok_or_else(|| ApiError::new("unknownFolder", "출력 폴더를 선택하세요."))?,
            );
            if !app.state::<Inputs>().known_folder(&p) {
                return Err(ApiError::new(
                    "unknownFolder",
                    "승인된 출력 폴더가 아닙니다.",
                ));
            }
            p
        };
        output::reveal(&path)
    })
    .await
}
