//! 灵动岛独立于主窗口和迷你模式。只记住开关，每次启动都以收起状态定位。
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

use crate::db::Database;
use crate::db::store::{get_setting, set_setting};
use crate::{AppState, MAIN_WINDOW_LABEL, tray};

pub const ISLAND_WINDOW_LABEL: &str = "island";
const ENABLED_KEY: &str = "island.enabled";
const COMPACT: (f64, f64) = (330.0, 48.0);
const EXPANDED: (f64, f64) = (380.0, 152.0);
const WITH_LYRICS: (f64, f64) = (380.0, 248.0);

// 窗口操作可能同步等待系统消息循环。只在异步命令和后台任务里取锁。
static WINDOW_OPS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn bounds(
    origin: PhysicalPosition<i32>,
    work: PhysicalSize<u32>,
    scale: f64,
    dimensions: (f64, f64),
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let (width, height) = dimensions;
    let size = PhysicalSize::new(
        work.width.min((width * scale).round() as u32),
        work.height.min((height * scale).round() as u32),
    );
    let top = (10.0 * scale).round() as u32;
    let position = PhysicalPosition::new(
        // 150% 缩放下收起宽度为 495 个物理像素。分别取两个中心，
        // 避免先对差值取整导致展开时中心向右跳一个像素。
        origin.x + (work.width / 2 - size.width / 2) as i32,
        origin.y + top.min(work.height - size.height) as i32,
    );
    (position, size)
}

fn layout(window: &WebviewWindow, dimensions: (f64, f64)) -> tauri::Result<()> {
    // 工作区排除了顶部任务栏 / 菜单栏，坐标可为负，避免混用逻辑像素和物理像素。
    if let Some(monitor) = window.primary_monitor()? {
        let area = monitor.work_area();
        let (position, size) = bounds(area.position, area.size, monitor.scale_factor(), dimensions);
        window.set_size(size)?;
        window.set_position(position)?;
    } else {
        let (width, height) = dimensions;
        window.set_size(tauri::LogicalSize::new(width, height))?;
        window.center()?;
    }
    Ok(())
}

fn create(app: &AppHandle) -> Result<(), String> {
    let window = WebviewWindowBuilder::new(
        app,
        ISLAND_WINDOW_LABEL,
        WebviewUrl::App("island.html".into()),
    )
    .title("轻听灵动岛")
    .inner_size(COMPACT.0, COMPACT.1)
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
    if let Err(e) = layout(&window, COMPACT).and_then(|()| window.show()) {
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

pub fn restore(app: &AppHandle) -> Result<(), String> {
    if let Some(db) = &app.state::<AppState>().db
        && preference(db)?
    {
        create(app)?;
    }
    Ok(())
}

pub fn is_active(app: &AppHandle) -> bool {
    app.get_webview_window(ISLAND_WINDOW_LABEL).is_some()
}

#[tauri::command]
pub async fn get_island_enabled(app: AppHandle) -> bool {
    let _guard = WINDOW_OPS.lock().await;
    is_active(&app)
}

async fn change(app: &AppHandle, requested: Option<bool>) -> Result<bool, String> {
    let _guard = WINDOW_OPS.lock().await;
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
            None => create(app),
        };
        if let Err(e) = result {
            save(db, previous)?;
            return Err(e);
        }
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

#[tauri::command]
pub async fn set_island_expanded(window: WebviewWindow, expanded: bool, lyrics: bool) -> Result<(), String> {
    if window.label() != ISLAND_WINDOW_LABEL {
        return Err("仅灵动岛可调整自身大小".into());
    }
    let _guard = WINDOW_OPS.lock().await;
    let dimensions = match (expanded, lyrics) {
        (false, _) => COMPACT,
        (true, false) => EXPANDED,
        (true, true) => WITH_LYRICS,
    };
    layout(&window, dimensions).map_err(|e| e.to_string())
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
    fn expanding_keeps_center_and_respects_scaled_work_area() {
        let origin = PhysicalPosition::new(-1920, 36);
        let work = PhysicalSize::new(1920, 1044);
        for (dimensions, height) in [(COMPACT, 72), (EXPANDED, 228), (WITH_LYRICS, 372)] {
            let (pos, size) = bounds(origin, work, 1.5, dimensions);
            assert_eq!(pos.x + size.width as i32 / 2, -960);
            assert_eq!(pos.y, 51);
            assert_eq!(size.height, height);
        }
        let tiny = PhysicalSize::new(320, 120);
        assert_eq!(bounds(origin, tiny, 1.0, WITH_LYRICS), (origin, tiny));
    }
}
