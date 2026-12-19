use crate::{
    payload::{self, Failure, InstallState, Options, Stage, CANCELLED},
    platform::{self, TempDir},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    borrow::Cow,
    error::Error,
    time::{Duration, Instant},
};
use tao::{
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    platform::{
        run_return::EventLoopExtRunReturn,
        windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    },
    window::{Icon, Window, WindowBuilder},
};
use wry::{
    http::Response, NewWindowResponse, WebContext, WebViewBuilder, WebViewBuilderExtWindows,
    WebViewExtWindows,
};

const PAGE: &str = "https://kilofitsetup.localhost/wizard.html";
const WIZARD: LogicalSize<f64> = LogicalSize::new(420.0, 520.0);
const REFLOW_MIN_HEIGHT: f64 = 452.0;

/// Sent with `init`, so the page never needs network access (`connect-src 'none'`).
const TRANSLATIONS: &str = include_str!("translations.json");
const NOTICES: &str = include_str!("notices.txt");
const LICENSE: &str = include_str!("../../LICENSE");

/// Reflow-first layout within the monitor's `rcWork` work area before applying `view.zoom()`.
fn layout(work: PhysicalSize<u32>, dpi: f64) -> (PhysicalSize<u32>, f64) {
    let max_width = (work.width as f64 * 0.88).floor().max(1.0);
    let max_height = (work.height as f64 * 0.84).floor().max(1.0);
    let scale = dpi
        .min(max_width / WIZARD.width)
        .min(max_height / REFLOW_MIN_HEIGHT);
    let mut size = WIZARD.to_physical::<u32>(scale);
    size.width = size.width.min(max_width as u32).max(1);
    size.height = size.height.min(max_height as u32).max(1);
    (size, (scale / dpi).clamp(0.25, 1.0))
}

fn fit_window(window: &Window, center: bool) -> f64 {
    let (origin, area, dpi) = if let Some(wa) = platform::window_monitor(window.hwnd()) {
        (
            PhysicalPosition::new(wa.left, wa.top),
            PhysicalSize::new(wa.width, wa.height),
            wa.dpi_scale,
        )
    } else if let Some(monitor) = window.current_monitor() {
        (monitor.position(), monitor.size(), window.scale_factor())
    } else {
        return 1.0;
    };
    let (size, zoom) = layout(area, dpi);
    if window.inner_size() != size {
        window.set_inner_size(size);
    }
    if center {
        let outer = window.outer_size();
        window.set_outer_position(PhysicalPosition::new(
            origin.x + (area.width.saturating_sub(outer.width) / 2) as i32,
            origin.y + (area.height.saturating_sub(outer.height) / 2) as i32,
        ));
    }
    zoom
}

#[derive(Deserialize, Debug, PartialEq, Eq)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    Ready {},
    Close {},
    Drag {},
    Install {
        desktop_shortcut: bool,
        auto_launch: bool,
    },
    RetryOptions {},
    Launch {},
}

enum Update {
    Input(Action),
    Progress(Stage),
    Finished(InstallState, Result<i32, Failure>),
}

fn asset(path: &str) -> Response<Cow<'static, [u8]>> {
    let (mime, data): (&str, &[u8]) = match path {
        "/wizard.html" => ("text/html; charset=utf-8", include_bytes!("wizard.html")),
        "/wizard.css" => ("text/css; charset=utf-8", include_bytes!("wizard.css")),
        "/wizard.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("wizard.js"),
        ),
        "/app-mark.png" => (
            "image/png",
            include_bytes!("../../src-tauri/icons/128x128@2x.png"),
        ),
        _ => {
            return Response::builder()
                .status(404)
                .body(Cow::Borrowed(&[] as &[u8]))
                .unwrap();
        }
    };
    Response::builder()
        .header("Content-Type", mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(Cow::Borrowed(data))
        .unwrap()
}

struct InitialState {
    installed_version: Option<String>,
    upgrading: bool,
    newer_installed: bool,
    install_path: String,
    desktop_shortcut: bool,
    language: &'static str,
    dark: bool,
}

impl InitialState {
    fn detect() -> Self {
        let installed_version = platform::installed_version();
        let upgrading = installed_version.is_some();
        let newer_installed =
            payload::newer_installed(installed_version.as_deref(), env!("CARGO_PKG_VERSION"));
        let install_path = platform::install_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| r"%LOCALAPPDATA%\KiloFit".into());
        // New installs leave the desktop alone; updates keep the shortcut the user has.
        let desktop_shortcut = upgrading && platform::existing_desktop_shortcut();
        Self {
            installed_version,
            upgrading,
            newer_installed,
            install_path,
            desktop_shortcut,
            language: platform::system_language(),
            dark: platform::system_dark_mode(),
        }
    }

    fn to_init_event(&self, translations: &Value) -> Value {
        json!({
            "event": "init",
            "translations": translations,
            "notices": format!("{NOTICES}\n{LICENSE}"),
            "version": env!("CARGO_PKG_VERSION"),
            "installedVersion": self.installed_version,
            "upgrading": self.upgrading,
            "newerInstalled": self.newer_installed,
            "path": self.install_path,
            "desktopShortcut": self.desktop_shortcut,
            "autoLaunch": true,
            "language": self.language,
            "dark": self.dark,
        })
    }
}

pub fn show() -> Result<i32, Box<dyn Error>> {
    let initial = InitialState::detect();
    let translations: Value = serde_json::from_str(TRANSLATIONS)?;
    let profile = TempDir::webview()?;
    let mut builder = EventLoopBuilder::<Update>::with_user_event();
    #[cfg(test)]
    tao::platform::windows::EventLoopBuilderExtWindows::with_any_thread(&mut builder, true);
    let mut events = builder.build();
    let proxy = events.create_proxy();

    let mut win_builder = WindowBuilder::new()
        .with_title("KiloFit Setup")
        .with_window_icon(Icon::from_resource(32512, None).ok())
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_resizable(false)
        .with_maximizable(false)
        .with_visible(false);

    if let Some(wa) = platform::cursor_monitor() {
        let (phys, _) = layout(PhysicalSize::new(wa.width, wa.height), wa.dpi_scale);
        win_builder = win_builder
            .with_inner_size(phys)
            .with_position(PhysicalPosition::new(
                wa.left + (wa.width.saturating_sub(phys.width) / 2) as i32,
                wa.top + (wa.height.saturating_sub(phys.height) / 2) as i32,
            ));
    } else {
        win_builder = win_builder.with_inner_size(WIZARD);
    }

    let window = win_builder.build(&events)?;
    let mut zoom = fit_window(&window, true);
    let mut refit = false;
    platform::style_window(window.hwnd(), initial.dark);

    let mut context = WebContext::new(Some(profile.path().to_path_buf()));
    let view = WebViewBuilder::new_with_web_context(&mut context)
        .with_https_scheme(true)
        .with_custom_protocol("kilofitsetup".into(), |_, request| {
            if request.uri().host() == Some("localhost") && request.method() == "GET" {
                asset(request.uri().path())
            } else {
                asset("")
            }
        })
        .with_url(PAGE)
        .with_devtools(false)
        .with_browser_extensions_enabled(false)
        .with_hotkeys_zoom(false)
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
        .with_drag_drop_handler(|_| true)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_navigation_handler(|url| url == PAGE)
        .with_ipc_handler(move |request| {
            if request.uri() == PAGE && request.body().len() <= 512 {
                if let Ok(action) = serde_json::from_str::<Action>(request.body()) {
                    let _ = proxy.send_event(Update::Input(action));
                }
            }
        })
        .build(&window)?;

    let send = |message: Value| view.evaluate_script(&format!("window.setupUpdate({message})"));
    let worker = events.create_proxy();
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut ready = false;
    let mut busy = false;
    let mut state = InstallState::default();
    let mut code = 0;

    events.run_return(|event, _, flow| {
        *flow = if ready {
            ControlFlow::Wait
        } else {
            ControlFlow::WaitUntil(deadline)
        };
        if !ready && Instant::now() >= deadline {
            *flow = ControlFlow::Exit;
            return;
        }
        match event {
            Event::WindowEvent {
                event: WindowEvent::ScaleFactorChanged { .. } | WindowEvent::Moved(_),
                ..
            } => refit = true,
            Event::MainEventsCleared if refit && ready && !window.is_minimized() => {
                refit = false;
                let next = fit_window(&window, false);
                if (next - zoom).abs() > 0.005 && view.zoom(next).is_ok() {
                    zoom = next;
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            }
            | Event::UserEvent(Update::Input(Action::Close {}))
                if !busy =>
            {
                *flow = ControlFlow::Exit;
            }
            Event::UserEvent(Update::Input(Action::Ready {})) if !ready => {
                if (zoom - 1.0).abs() > 0.005 {
                    let _ = view.zoom(zoom);
                }
                if send(initial.to_init_event(&translations)).is_err() {
                    *flow = ControlFlow::Exit;
                    return;
                }
                ready = true;
                if cfg!(test) {
                    *flow = ControlFlow::Exit;
                } else {
                    window.set_visible(true);
                    window.set_focus();
                }
            }
            Event::UserEvent(Update::Input(Action::Drag {})) => {
                let _ = window.drag_window();
            }
            Event::UserEvent(Update::Input(
                action @ (Action::Install { .. } | Action::RetryOptions {}),
            )) if ready && !busy && !state.options_done => {
                if initial.newer_installed {
                    code = Failure::Newer.code();
                    let _ = send(json!({"event": "error", "code": Failure::Newer}));
                    return;
                }
                let mut job = match action {
                    Action::Install {
                        desktop_shortcut,
                        auto_launch,
                    } if !state.nsis_done => InstallState::new(
                        Options {
                            desktop_shortcut,
                            auto_launch,
                        },
                        initial.upgrading,
                    ),
                    Action::RetryOptions {} if state.nsis_done => state,
                    _ => return,
                };
                busy = true;
                let tx = worker.clone();
                let spawned = std::thread::Builder::new()
                    .name("kilofit-setup".into())
                    .spawn(move || {
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            job.run(|stage| {
                                let _ = tx.send_event(Update::Progress(stage));
                            })
                        }))
                        .unwrap_or_else(|_| Err(job.failure()));
                        let _ = tx.send_event(Update::Finished(job, result));
                    });
                if spawned.is_err() {
                    let _ = worker.send_event(Update::Finished(state, Err(state.failure())));
                }
            }
            Event::UserEvent(Update::Progress(stage)) => {
                let _ = send(json!({"event": "progress", "stage": stage}));
            }
            Event::UserEvent(Update::Finished(completed, result)) => {
                busy = false;
                state = completed;
                match result {
                    Ok(CANCELLED) => {
                        code = CANCELLED;
                        *flow = ControlFlow::Exit;
                    }
                    Ok(_) => {
                        code = 0;
                        let _ = send(json!({
                            "event": "done",
                            "upgraded": state.upgraded,
                            "autoLaunch": state.options.auto_launch
                        }));
                    }
                    Err(err) => {
                        code = err.code();
                        let _ = send(json!({
                            "event": "error",
                            "code": err,
                            "canRetryOptions": state.nsis_done && !state.options_done
                        }));
                    }
                }
            }
            Event::UserEvent(Update::Input(Action::Launch {})) if state.options_done && !busy => {
                if platform::launch() {
                    code = 0;
                    *flow = ControlFlow::Exit;
                } else {
                    code = Failure::Launch.code();
                    let _ = send(json!({
                        "event": "error",
                        "code": Failure::Launch,
                        "canRetryOptions": false
                    }));
                }
            }
            _ => (),
        }
    });

    // Query WebView2 browser PID before tearing down webview & context so close_browser() waits
    // for all file locks to release before deleting the isolated temp profile directory.
    let mut browser_pid = 0u32;
    let pid = unsafe { view.webview().BrowserProcessId(&mut browser_pid) }
        .ok()
        .map(|()| browser_pid);
    drop(view);
    drop(context);
    drop(window);
    platform::close_browser(pid, profile);

    if ready {
        Ok(code)
    } else {
        Err("Setup view unavailable".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Opens the real (hidden) window: the protocol, the page policy and the first message must work.
    #[test]
    fn webview_loads_the_wizard_and_becomes_ready() {
        assert_eq!(show().unwrap(), 0);
    }

    #[test]
    fn wizard_reflows_before_zooming_on_short_work_areas() {
        assert_eq!(
            layout(PhysicalSize::new(1920, 1032), 1.5),
            (PhysicalSize::new(630, 780), 1.0)
        );
        let (size_1366, zoom_1366) = layout(PhysicalSize::new(1366, 720), 1.25);
        assert_eq!(zoom_1366, 1.0);
        assert_eq!(size_1366.width, 525);
        assert!(size_1366.height <= (720.0 * 0.84) as u32);
    }

    #[test]
    fn wizard_and_webview_fit_the_same_work_area() {
        for (width, height) in [
            (800, 552),
            (960, 592),
            (1280, 720),
            (1366, 720),
            (1920, 1008),
            (1920, 1032),
            (720, 1200),
            (3840, 2040),
        ] {
            for dpi in [1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5] {
                let (size, zoom) = layout(PhysicalSize::new(width, height), dpi);
                assert!(
                    size.width as f64 <= width as f64 * 0.88 + 0.5,
                    "width overflow at {width}x{height}@{dpi}: {size:?}"
                );
                assert!(
                    size.height as f64 <= height as f64 * 0.84 + 0.5,
                    "height overflow at {width}x{height}@{dpi}: {size:?}"
                );
                assert!(
                    zoom > 0.24 && zoom <= 1.0,
                    "invalid zoom at {width}x{height}@{dpi}: {zoom}"
                );
                let viewport = size.to_logical::<f64>(dpi * zoom);
                assert!(
                    (viewport.width - WIZARD.width).abs() <= 1.0,
                    "viewport width drift at {width}x{height}@{dpi}: {viewport:?}"
                );
                assert!(
                    (REFLOW_MIN_HEIGHT - 1.0..=WIZARD.height + 1.0).contains(&viewport.height),
                    "viewport height out of reflow range at {width}x{height}@{dpi}: {viewport:?}"
                );
            }
        }
    }

    #[test]
    fn translations_cover_all_four_languages_and_keys() {
        let rows: Value = serde_json::from_str(include_str!("translations.json")).unwrap();
        let map = rows.as_object().unwrap();
        assert!(!map.is_empty());
        for (key, values) in map {
            let list = values.as_array().unwrap();
            assert_eq!(list.len(), 4, "{key} must have [en, ko, ja, zh]");
            let texts: Vec<&str> = list.iter().map(|v| v.as_str().unwrap()).collect();
            assert!(
                texts.iter().all(|s| !s.trim().is_empty()),
                "{key} has empty translation"
            );
            // Verify placeholder parity across all 4 languages.
            for placeholder in ["{n}", "{from}", "{to}"] {
                let first = texts[0].contains(placeholder);
                for (idx, t) in texts.iter().enumerate() {
                    assert_eq!(
                        t.contains(placeholder),
                        first,
                        "{key} lang[{idx}] placeholder mismatch for {placeholder}"
                    );
                }
            }
        }
        for key in include_str!("wizard.html")
            .split("data-i18n=\"")
            .skip(1)
            .map(|part| part.split('"').next().unwrap())
            .chain([
                "title",
                "language",
                "close",
                "pauseMotion",
                "playMotion",
                "hudReady",
                "hudBusy",
                "hudDone",
                "hudError",
                "hudSpecs",
                "subtitle",
                "upgradeKeep",
                "autoLaunch",
                "openingSoon",
                "desktop",
                "location",
                "installButton",
                "upgradeButton",
                "notices",
                "back",
                "step",
                "verify",
                "install",
                "options",
                "check",
                "setup",
                "finish",
                "done",
                "upgraded",
                "complete",
                "completeUpgraded",
                "launch",
                "errorTitle",
                "errIntegrity",
                "errExtract",
                "errInstall",
                "errConflict",
                "errNewer",
                "errOptions",
                "errLaunch",
                "errBusy",
                "retry",
                "retryOptions",
            ])
        {
            assert!(map.contains_key(key), "missing translation key: {key}");
        }
    }

    #[test]
    fn protocol_serves_only_allowlisted_assets() {
        for (name, mime) in [
            ("/wizard.html", "text/html; charset=utf-8"),
            ("/wizard.css", "text/css; charset=utf-8"),
            ("/wizard.js", "text/javascript; charset=utf-8"),
            ("/app-mark.png", "image/png"),
        ] {
            let response = asset(name);
            assert_eq!(response.status(), 200, "{name}");
            assert_eq!(response.headers()["content-type"], mime, "{name}");
            assert_eq!(response.headers()["x-content-type-options"], "nosniff");
            assert!(!response.body().is_empty(), "{name}");
        }
        for blocked in [
            "/",
            "/../Cargo.toml",
            "/translations.json",
            "/notices.txt",
            "/wizard.html?x=1",
        ] {
            assert_eq!(asset(blocked).status(), 404, "{blocked}");
        }
    }

    #[test]
    fn page_policy_is_strict_and_the_markup_has_nothing_inline() {
        let html = include_str!("wizard.html");
        assert!(html.contains(
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'"
        ));
        assert!(!html.contains("unsafe-") && !html.contains("style=") && !html.contains("<style"));
        assert!(!html.contains(" onclick") && !html.contains(" onload"));
        for source in [html, include_str!("wizard.css"), include_str!("wizard.js")] {
            assert!(!source.contains("http://") && !source.contains("https://"));
            assert!(!source.contains("fetch(") && !source.contains("@import"));
        }
    }

    #[test]
    fn init_carries_texts_notices_and_safe_defaults() {
        let translations: Value = serde_json::from_str(TRANSLATIONS).unwrap();
        let mut state = InitialState {
            installed_version: None,
            upgrading: false,
            newer_installed: false,
            install_path: r"C:\Users\Demo\AppData\Local\KiloFit".into(),
            desktop_shortcut: false,
            language: "ko",
            dark: true,
        };
        let fresh = state.to_init_event(&translations);
        assert_eq!(fresh["translations"], translations);
        assert_eq!(fresh["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(fresh["desktopShortcut"], false);
        assert_eq!(fresh["autoLaunch"], true);
        let notices = fresh["notices"].as_str().unwrap();
        assert!(notices.contains("Copyright © 2026 shrimpdev") && notices.contains("GPL-3.0-only"));
        assert!(notices.contains("GNU GENERAL PUBLIC LICENSE"));
        state.installed_version = Some("0.1.0".into());
        state.upgrading = true;
        state.desktop_shortcut = true;
        let update = state.to_init_event(&translations);
        assert_eq!(update["installedVersion"], "0.1.0");
        assert_eq!(update["desktopShortcut"], true);
    }

    #[test]
    fn ipc_only_accepts_known_actions_and_rejects_unknown_fields() {
        for name in ["ready", "close", "drag", "retry_options", "launch"] {
            assert!(serde_json::from_value::<Action>(json!({"action": name})).is_ok());
        }
        assert_eq!(
            serde_json::from_value::<Action>(json!({
                "action": "install",
                "desktop_shortcut": false,
                "auto_launch": true
            }))
            .unwrap(),
            Action::Install {
                desktop_shortcut: false,
                auto_launch: true
            }
        );
        for bad in [
            json!({"action": "launch", "extra": 1}),
            json!({"action": "install", "desktop_shortcut": true}),
            json!({"action": "install", "desktop_shortcut": "yes", "auto_launch": false}),
            json!({"action": "install", "desktop_shortcut": false, "auto_launch": false, "path": "C:\\x"}),
            json!({"action": "exec"}),
        ] {
            assert!(serde_json::from_value::<Action>(bad).is_err());
        }
    }
}
