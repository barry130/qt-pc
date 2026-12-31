//! 灵动岛独立于主窗口和迷你模式。偏好只保存在本机，每次启动都以收起状态定位。
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::db::Database;
use crate::db::store::{get_setting, set_setting};
use crate::ipc_guard::ISLAND_WINDOW_LABEL;
use crate::island_monitor::{MonitorOptions, Sampler, Snapshot};
use std::sync::Arc;
use crate::{AppState, MAIN_WINDOW_LABEL, tray};

const ENABLED_KEY: &str = "island.enabled";
const OPTIONS_KEY: &str = "native.island.options";

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Shape {
    #[default]
    Capsule,
    Notch,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IslandOptions {
    width: u16,
    #[serde(default)]
    expanded_width: u16,
    match_compact: bool,
    scroll_lyrics: bool,
    x: u8,
    y: u8,
    shape: Shape,
    lines: u8,
    expanded_lines: u8,
    click_through: bool,
    opacity: u8,
    idle_clock: bool,
    font_size: u8,
    show_cover: bool,
    show_waveform: bool,
    show_translation: bool,
    hover_expand: bool,
    calendar_on_idle: bool,
    sunday_first: bool,
    hour12: bool,
    monitor: MonitorOptions,
}

impl Default for IslandOptions {
    fn default() -> Self {
        Self {
            width: 330,
            expanded_width: 440,
            match_compact: false,
            scroll_lyrics: true,
            x: 50,
            y: 1,
            shape: Shape::Capsule,
            lines: 1,
            expanded_lines: 3,
            click_through: false,
            opacity: 75,
            idle_clock: true,
            font_size: 14,
            show_cover: true,
            show_waveform: true,
            show_translation: true,
            hover_expand: true,
            calendar_on_idle: false,
            sunday_first: false,
            hour12: false,
            monitor: MonitorOptions::default(),
        }
    }
}

impl IslandOptions {
    fn normalized(mut self) -> Self {
        self.width = self.width.clamp(260, 900);
        // 旧设置只有收起宽度，展开时沿用此前的最小宽度。
        self.expanded_width = if self.expanded_width == 0 {
            self.width.max(380)
        } else {
            self.expanded_width.clamp(260, 900)
        };
        self.x = self.x.min(100);
        self.y = self.y.min(100);
        self.lines = self.lines.clamp(1, 3);
        self.expanded_lines = self.expanded_lines.clamp(1, 3);
        self.opacity = self.opacity.clamp(20, 100);
        self.font_size = self.font_size.clamp(12, 20);
        self.monitor = self.monitor.normalized();
        self
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
enum View {
    #[default]
    Compact,
    Music,
    Lyrics,
    Calendar,
    Monitor,
}

impl View {
    fn dimensions(self, options: IslandOptions) -> (f64, f64) {
        let compact = self == Self::Compact || options.match_compact;
        let width = f64::from(if compact { options.width } else { options.expanded_width });
        // 每句单行滚动，歌词区高度稳定，避免位置随每句长短跳动。
        let lines = f64::from(if compact { options.lines } else { options.expanded_lines });
        let extra = f64::from(options.font_size.saturating_sub(14));
        match self {
            Self::Compact => (width, 48.0 + 16.0 * (lines - 1.0) + extra * lines),
            Self::Music => (width, 152.0),
            Self::Lyrics => {
                let translation = if options.show_translation { 19.0 + extra } else { 0.0 };
                (width, 172.0 + 19.0 * (lines - 1.0) + extra * lines + translation)
            }
            Self::Calendar => (width, 352.0),
            Self::Monitor => (width.max(400.0), options.monitor.height()),
        }
    }

    fn monitor_plan(self, options: MonitorOptions) -> Option<MonitorOptions> {
        match self {
            Self::Compact => options.compact_plan(),
            // 入口、收起指示器和未显示的排行数量都不应重置计数器。
            Self::Monitor if options.enabled => Some(MonitorOptions {
                compact: Default::default(),
                open_first: false,
                count: if options.top { options.count } else { 3 },
                ..options
            }),
            _ => None,
        }
    }

    fn ignores_mouse(self, options: IslandOptions) -> bool {
        self == Self::Compact && options.click_through
    }
}

type SharedSampler = Arc<tokio::sync::Mutex<Sampler>>;

// 只在后台任务中等待窗口操作。启动恢复在主线程注册状态，展开与换页无需读库。
#[derive(Default)]
struct IslandState {
    options: IslandOptions,
    view: View,
    compact_sampler: Option<SharedSampler>,
    panel_sampler: Option<SharedSampler>,
    saved: IslandOptions,
}

impl IslandState {
    // Only invalidate counters whose inputs changed. Resizing and navigating
    // between music, calendar and monitor do not change either collection plan.
    fn update_options(&mut self, options: IslandOptions) {
        let previous = self.options.monitor;
        if previous.compact_plan() != options.monitor.compact_plan() {
            self.compact_sampler = None;
        }
        if View::Monitor.monitor_plan(previous) != View::Monitor.monitor_plan(options.monitor) {
            self.panel_sampler = None;
        }
        self.options = options;
    }

    fn monitor_sampler(&mut self, compact: bool) -> Option<(MonitorOptions, SharedSampler)> {
        let (view, slot) = if compact {
            (View::Compact, &mut self.compact_sampler)
        } else if self.view == View::Monitor {
            (View::Monitor, &mut self.panel_sampler)
        } else {
            return None;
        };
        let plan = view.monitor_plan(self.options.monitor)?;
        Some((plan, slot.get_or_insert_with(Arc::default).clone()))
    }
}

type WindowOps = tokio::sync::Mutex<IslandState>;

fn offset(work: u32, size: u32, percent: u8) -> i32 {
    if percent == 50 {
        // 奇数宽度与偶数宽度切换时保持相同的物理中心。
        return (work / 2 - size / 2) as i32;
    }
    (f64::from(work - size) * f64::from(percent) / 100.0).round() as i32
}

fn bounds(
    origin: PhysicalPosition<i32>,
    work: PhysicalSize<u32>,
    scale: f64,
    options: IslandOptions,
    view: View,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let (width, height) = view.dimensions(options);
    let size = PhysicalSize::new(
        work.width.min((width * scale).round() as u32),
        work.height.min((height * scale).round() as u32),
    );
    let y = if options.shape == Shape::Notch { 0 } else { options.y };
    let position = PhysicalPosition::new(
        origin.x + offset(work.width, size.width, options.x),
        origin.y + offset(work.height, size.height, y),
    );
    (position, size)
}

fn layout(window: &WebviewWindow, options: IslandOptions, view: View) -> tauri::Result<()> {
    // 先穿透再收起，先展开再接管点击，避免调整尺寸时截获浏览器的点击。
    let pass = view.ignores_mouse(options);
    if pass {
        window.set_ignore_cursor_events(true)?;
    }
    if let Some(monitor) = window.primary_monitor()? {
        let area = monitor.work_area();
        let (position, size) = bounds(area.position, area.size, monitor.scale_factor(), options, view);
        window.set_size(size)?;
        window.set_position(position)?;
    } else {
        let (width, height) = view.dimensions(options);
        window.set_size(tauri::LogicalSize::new(width, height))?;
        window.center()?;
    }
    if !pass {
        window.set_ignore_cursor_events(false)?;
    }
    Ok(())
}

fn create(app: &AppHandle, options: IslandOptions) -> Result<(), String> {
    let (width, height) = View::Compact.dimensions(options);
    let window = WebviewWindowBuilder::new(
        app,
        ISLAND_WINDOW_LABEL,
        WebviewUrl::App("island.html".into()),
    )
    .title("轻听灵动岛")
    .inner_size(width, height)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .additional_browser_args(crate::webview_mem::BROWSER_ARGS)
    .build()
    .map_err(|e| format!("创建灵动岛失败：{e}"))?;
    if let Err(e) = layout(&window, options, View::Compact).and_then(|()| window.show()) {
        let _ = window.destroy();
        return Err(format!("显示灵动岛失败：{e}"));
    }
    Ok(())
}

fn preference(db: &Database) -> Result<bool, String> {
    Ok(db.with(|conn| get_setting(conn, ENABLED_KEY))?.as_deref() == Some("true"))
}

fn save(db: &Database, enabled: bool) -> Result<(), String> {
    db.with(|conn| set_setting(conn, ENABLED_KEY, if enabled { "true" } else { "false" }))
}

fn load_options(db: &Database) -> Result<IslandOptions, String> {
    let saved = db.with(|conn| get_setting(conn, OPTIONS_KEY))?;
    Ok(saved.as_deref()
        .and_then(|json| serde_json::from_str::<IslandOptions>(json).ok())
        .unwrap_or_default()
        .normalized())
}

pub fn restore(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let options = state.db.as_deref()
        .and_then(|db| load_options(db).map_err(|e| log::warn!("[island] {e}")).ok())
        .unwrap_or_default();
    app.manage(WindowOps::new(IslandState { options, saved: options, ..Default::default() }));
    if let Some(db) = &state.db && preference(db)? {
        create(app, options)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn get_island_options(app: AppHandle) -> IslandOptions {
    app.state::<WindowOps>().lock().await.options
}

#[tauri::command]
pub async fn preview_island_options(window: WebviewWindow, options: IslandOptions) -> Result<(), String> {
    apply_options(window, options, false).await
}

#[tauri::command]
pub async fn set_island_options(window: WebviewWindow, options: IslandOptions) -> Result<(), String> {
    apply_options(window, options, true).await
}

async fn apply_options(window: WebviewWindow, options: IslandOptions, persist: bool) -> Result<(), String> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err("请在主窗口设置灵动岛".into());
    }
    let app = window.app_handle();
    let ops = app.state::<WindowOps>();
    let mut state = ops.lock().await;
    let options = options.normalized();
    let previous = state.options;
    let changed = previous != options;
    let write = persist && options != state.saved;
    if !changed && !write {
        return Ok(());
    }

    let view = state.view;
    let next_view = if view == View::Monitor && !options.monitor.enabled { View::Music } else { view };
    let needs_layout = next_view.dimensions(options) != view.dimensions(previous)
        || next_view.ignores_mouse(options) != view.ignores_mouse(previous)
        || (options.x, options.y, options.shape) != (previous.x, previous.y, previous.shape);
    let island = app.get_webview_window(ISLAND_WINDOW_LABEL);
    let apply = || -> Result<(), String> {
        if let Some(win) = &island && needs_layout {
            layout(win, options, next_view).map_err(|e| format!("调整灵动岛失败：{e}"))?;
        }
        if write {
            let app_state = app.state::<AppState>();
            let db = app_state.db.as_deref().ok_or("无法保存灵动岛设置")?;
            let json = serde_json::to_string(&options).map_err(|e| format!("{e}"))?;
            db.with(|conn| set_setting(conn, OPTIONS_KEY, &json))?;
        }
        Ok(())
    };
    if let Err(e) = apply() {
        if let Some(win) = &island && needs_layout {
            let _ = layout(win, previous, view);
        }
        return Err(e);
    }

    if write {
        state.saved = options;
    }
    state.update_options(options);
    state.view = next_view;
    // 封面、时钟和监控入口等只改变网页内容，仍需通知小窗。预览落盘时无需重发。
    if changed && let Some(win) = island {
        let _ = win.emit_to(ISLAND_WINDOW_LABEL, "island-options", options);
    }
    Ok(())
}

pub fn is_active(app: &AppHandle) -> bool {
    app.get_webview_window(ISLAND_WINDOW_LABEL).is_some()
}

#[tauri::command]
pub async fn get_island_enabled(app: AppHandle) -> bool {
    let ops = app.state::<WindowOps>();
    let _guard = ops.lock().await;
    is_active(&app)
}

async fn change(app: &AppHandle, requested: Option<bool>) -> Result<bool, String> {
    let ops = app.state::<WindowOps>();
    let mut runtime = ops.lock().await;
    let existing = app.get_webview_window(ISLAND_WINDOW_LABEL);
    let enabled = requested.unwrap_or(existing.is_none());
    let state = app.state::<AppState>();
    let db = state.db.as_deref().ok_or("无法保存灵动岛设置")?;
    if enabled != existing.is_some() {
        // 先保存，避免关闭窗口后写库失败却无法给原窗口反馈。系统调用失败时恢复偏好。
        let previous = preference(db)?;
        save(db, enabled)?;
        let result = match existing {
            Some(window) => window.destroy().map_err(|e| format!("关闭灵动岛失败：{e}")),
            None => create(app, runtime.options),
        };
        if let Err(e) = result {
            save(db, previous)?;
            return Err(e);
        }
        runtime.compact_sampler = None;
        runtime.panel_sampler = None;
        runtime.view = View::Compact;
        tray::sync_island_checked(app, enabled);
        let _ = app.emit_to(MAIN_WINDOW_LABEL, "island-window-changed", enabled);
    }
    Ok(enabled)
}

#[tauri::command]
pub async fn set_island_enabled(app: AppHandle, enabled: bool) -> Result<bool, String> {
    change(&app, Some(enabled)).await
}

// 托盘与系统关闭事件都在主线程，不能在回调中阻塞等待 WebView2。
pub fn request_change(app: &AppHandle, enabled: Option<bool>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = change(&app, enabled).await {
            tray::sync_island_checked(&app, is_active(&app));
            log::warn!("[island] {e}");
        }
    });
}

pub fn toggle_panel(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(ISLAND_WINDOW_LABEL) {
        let _ = win.emit_to(ISLAND_WINDOW_LABEL, "island-toggle-panel", ());
    }
}

#[tauri::command]
pub async fn set_island_expanded(
    window: WebviewWindow,
    expanded: bool,
    lyrics: bool,
    calendar: Option<bool>,
    monitor: Option<bool>,
) -> Result<(), String> {
    if window.label() != ISLAND_WINDOW_LABEL {
        return Err("仅灵动岛可调整自身大小".into());
    }
    let ops = window.state::<WindowOps>();
    let mut state = ops.lock().await;
    let view = if !expanded {
        View::Compact
    } else if monitor == Some(true) && state.options.monitor.enabled {
        View::Monitor
    } else if calendar == Some(true) {
        View::Calendar
    } else if lyrics {
        View::Lyrics
    } else {
        View::Music
    };
    if state.view == view {
        return Ok(());
    }
    if let Err(e) = layout(&window, state.options, view) {
        let _ = layout(&window, state.options, state.view);
        return Err(format!("调整灵动岛失败：{e}"));
    }
    state.view = view;
    Ok(())
}

#[tauri::command]
pub async fn sample_island_monitor(window: WebviewWindow, compact: bool) -> Result<Snapshot, String> {
    if window.label() != ISLAND_WINDOW_LABEL {
        return Err("仅限灵动岛读取系统状态".into());
    }
    // Native preferences and the actual window view determine the fields. The caller
    // cannot expand the scope. Release the layout lock before any OS collection.
    let (plan, mut sampler) = {
        let ops = window.state::<WindowOps>();
        let mut state = ops.lock().await;
        let (plan, sampler) = state.monitor_sampler(compact).ok_or("监控未启用")?;
        (plan, sampler.try_lock_owned().map_err(|_| "正在采样")?)
    };
    tauri::async_runtime::spawn_blocking(move || sampler.sample(plan))
        .await
        .map_err(|_| "系统状态读取失败".into())
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum IslandAction {
    Ready,
    Previous,
    Toggle,
    Next,
    Main,
}

#[tauri::command]
pub async fn island_action(window: WebviewWindow, action: IslandAction) -> Result<(), String> {
    if window.label() != ISLAND_WINDOW_LABEL {
        return Err("仅灵动岛可发送控制指令".into());
    }
    let app = window.app_handle();
    // 主窗拥有私人 FM 补歌、广播重连与当前队列，灵动岛不复制这些状态。
    if matches!(action, IslandAction::Main) {
        tray::show_main_window(app);
        return Ok(());
    }
    app.emit_to(MAIN_WINDOW_LABEL, "island-control", action).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_by_default_and_persists_both_choices() {
        let db = Database::open_in_memory().unwrap();
        assert!(!preference(&db).unwrap());
        save(&db, true).unwrap();
        assert!(preference(&db).unwrap());
        save(&db, false).unwrap();
        assert!(!preference(&db).unwrap());
    }

    #[test]
    fn only_visible_monitor_fields_are_sampled() {
        use crate::island_monitor::Compact;
        let mut options = MonitorOptions { compact: Compact::Network, top: true, gpu: true, ..Default::default() };
        assert!(View::Monitor.monitor_plan(options).is_none());
        assert!(View::Compact.monitor_plan(options).is_none());
        options.enabled = true;
        assert!(View::Monitor.monitor_plan(options).unwrap().top);
        let plan = View::Compact.monitor_plan(options).unwrap();
        assert!(plan.network);
        assert!(!(plan.app || plan.top || plan.cpu || plan.gpu || plan.memory));
        assert_eq!(plan.interval, 1);
        let other_panel = MonitorOptions { interval: 10, count: 5, open_first: true, gpu: false, ..options };
        assert_eq!(View::Compact.monitor_plan(other_panel), Some(plan));
        assert_eq!(View::Monitor.monitor_plan(other_panel).unwrap().interval, 10);
        let other_entry = MonitorOptions { compact: Compact::Off, open_first: true, ..options };
        assert_eq!(View::Monitor.monitor_plan(other_entry), View::Monitor.monitor_plan(options));
        for view in [View::Calendar, View::Music, View::Lyrics] {
            assert!(view.monitor_plan(options).is_none());
        }
        options.network = false;
        assert!(View::Compact.monitor_plan(options.normalized()).is_none());
    }

    #[test]
    fn compact_baseline_survives_view_changes_but_never_grants_access_to_processes() {
        use crate::island_monitor::Compact;
        let mut state = IslandState::default();
        let monitor = MonitorOptions {
            enabled: true, compact: Compact::Network, top: true, ..Default::default()
        };
        state.update_options(IslandOptions { monitor, ..Default::default() });
        let (_, compact) = state.monitor_sampler(true).unwrap();
        for view in [View::Lyrics, View::Monitor, View::Calendar, View::Music, View::Compact] {
            state.view = view;
            let (plan, current) = state.monitor_sampler(true).unwrap();
            assert!(Arc::ptr_eq(&compact, &current));
            assert!(plan.network && !plan.top && !plan.app);
            assert_eq!(state.monitor_sampler(false).is_some(), view == View::Monitor);
        }
        let panel = state.panel_sampler.clone().unwrap();
        state.view = View::Monitor;
        assert!(Arc::ptr_eq(&panel, &state.monitor_sampler(false).unwrap().1));
        assert!(!Arc::ptr_eq(&compact, &panel));
        let mut options = state.options;
        options.monitor.interval = 10;
        state.update_options(options);
        assert!(state.panel_sampler.is_none());
        assert!(Arc::ptr_eq(&compact, &state.monitor_sampler(true).unwrap().1));
        options.monitor.compact = Compact::Cpu;
        state.update_options(options);
        assert!(state.compact_sampler.is_none());
        assert!(state.monitor_sampler(true).unwrap().0.cpu);
        assert!(state.monitor_sampler(false).is_some());
        options.monitor.enabled = false;
        state.update_options(options);
        assert!(state.compact_sampler.is_none() && state.panel_sampler.is_none());
        assert!(state.monitor_sampler(true).is_none() && state.monitor_sampler(false).is_none());
    }

    #[test]
    fn expanding_keeps_center_and_respects_scaled_work_area() {
        let origin = PhysicalPosition::new(-1920, 36);
        let work = PhysicalSize::new(1920, 1044);
        let options = IslandOptions::default();
        for (view, height) in [(View::Compact, 72), (View::Music, 228), (View::Lyrics, 344), (View::Calendar, 528)] {
            let (pos, size) = bounds(origin, work, 1.5, options, view);
            assert_eq!(pos.x + size.width as i32 / 2, -960);
            assert!((41..=46).contains(&pos.y));
            assert_eq!(size.height, height);
        }
        let tiny = PhysicalSize::new(320, 120);
        assert_eq!(bounds(origin, tiny, 1.0, options, View::Lyrics), (origin, tiny));
    }

    #[test]
    fn compact_and_panel_can_use_separate_or_linked_sizes() {
        let mut options = IslandOptions {
            width: 280, expanded_width: 540, lines: 2, expanded_lines: 3,
            show_translation: false, ..Default::default()
        };
        assert_eq!(View::Compact.dimensions(options), (280.0, 64.0));
        assert_eq!(View::Lyrics.dimensions(options), (540.0, 210.0));
        options.match_compact = true;
        assert_eq!(View::Music.dimensions(options), (280.0, 152.0));
        assert_eq!(View::Lyrics.dimensions(options), (280.0, 191.0));
        assert_eq!(View::Monitor.dimensions(options).0, 400.0);
        options.match_compact = false;
        assert_eq!(View::Calendar.dimensions(options).0, 540.0);
    }

    #[test]
    fn handles_legacy_and_invalid_settings_and_keeps_notch_at_top() {
        let db = Database::open_in_memory().unwrap();
        assert_eq!(load_options(&db).unwrap(), IslandOptions::default());
        db.with(|c| set_setting(c, OPTIONS_KEY, "bad")).unwrap();
        assert_eq!(load_options(&db).unwrap(), IslandOptions::default());
        db.with(|c| set_setting(c, OPTIONS_KEY,
            r#"{"width":9999,"lines":4,"expandedLines":0,"x":125,"y":100,"clickThrough":true}"#)).unwrap();
        let mut options = load_options(&db).unwrap();
        assert_eq!((options.width, options.lines, options.expanded_lines, options.x), (900, 3, 1, 100));
        assert_eq!(options.expanded_width, 900);
        assert!(options.scroll_lyrics);
        assert!(!options.match_compact);
        assert!(View::Compact.ignores_mouse(options));
        assert!(!View::Music.ignores_mouse(options));
        assert!(!View::Calendar.ignores_mouse(options));
        let origin = PhysicalPosition::new(-1440, -900);
        let work = PhysicalSize::new(1440, 900);
        let (pos, size) = bounds(origin, work, 1.25, options, View::Compact);
        assert_eq!((pos.x, pos.y, size.height), (-1125, -100, 100));
        options.shape = Shape::Notch;
        assert_eq!(bounds(origin, work, 1.25, options, View::Calendar).0.y, -900);
    }
}
