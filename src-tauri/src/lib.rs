// 松江微公交 桌面挂件 —— Tauri 后端
//
// 结构说明：
//   - 前端界面位于 ../src，为原生 HTML/JS（无打包器，直接静态托管）
//   - 网络请求与接口签名在 Rust 侧完成：一是绕过浏览器跨域限制，
//     二是避免把调用凭据泄露到前端页面
//
// 挂件特性：无边框可拖动、置顶可切换、窗口高度自适应内容、系统托盘、全局快捷键

use serde_json::Value;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, LogicalSize, Manager, PhysicalPosition, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

// —— 松江微公交公开接口常量（取自其前端公开 JS，非个人账号）——
const REMOTE_BASE: &str = "https://xlcx.shsjgj.com:55027";
const ACCOUNT: &str = "bst";
const PASSWORD: &str = "bst!2017";
const APPID: &str = "sjwgj";

/// 应用运行状态
#[derive(Default)]
struct AppState {
    on_top: Mutex<bool>,
}

/// 代理查询远端接口：由 Rust 补齐 uid/appid/pwd 签名
#[tauri::command]
async fn query_api(name: String, param: Value) -> Result<Value, String> {
    if !matches!(name.as_str(), "RoadlineStation.ashx" | "PredictionPlan.ashx") {
        return Err(format!("不允许的接口: {name}"));
    }
    // 签名：uid = 账号_时间戳；pwd = md5(账号 + 时间戳 + 密码)
    let ts = chrono::Local::now().format("%Y%m%d%H%M%S").to_string();
    let uid = format!("{ACCOUNT}_{ts}");
    let pwd = format!("{:x}", md5::compute(format!("{ACCOUNT}{ts}{PASSWORD}")));
    let param_json = serde_json::to_string(&param).map_err(|e| e.to_string())?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post(format!("{REMOTE_BASE}/api/{name}"))
        .header("Referer", format!("{REMOTE_BASE}/app/lineDetail.html"))
        .form(&[
            ("uid", uid.as_str()),
            ("appid", APPID),
            ("pwd", pwd.as_str()),
            ("param", param_json.as_str()),
        ])
        .send()
        .await
        .map_err(|e| format!("请求失败: {e}"))?;
    resp.json::<Value>().await.map_err(|e| format!("解析失败: {e}"))
}

/// 窗口高度自适应内容（宽度不变）；高度上限取屏幕高度的 92%
#[tauri::command]
fn fit_size(window: WebviewWindow, height: f64) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let max_h = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| m.size().to_logical::<f64>(scale).height * 0.92)
        .unwrap_or(900.0);
    let h = height.clamp(60.0, max_h);
    let w = window
        .inner_size()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(scale)
        .width;
    window
        .set_size(LogicalSize::new(w, h))
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 把窗口贴到屏幕右上角（带外边距）
fn place_top_right(win: &WebviewWindow) -> tauri::Result<()> {
    let margin = 16.0f64;
    let scale = win.scale_factor()?;
    let mon = win
        .current_monitor()?
        .or_else(|| win.primary_monitor().ok().flatten());
    if let Some(mon) = mon {
        let m = mon.position();
        let ms = mon.size();
        let ws = win.outer_size()?;
        let x = m.x + ms.width as i32 - ws.width as i32 - (margin * scale) as i32;
        let y = m.y + (margin * scale) as i32;
        win.set_position(PhysicalPosition::new(x, y))?;
    }
    Ok(())
}

/// 切换窗口置顶，返回切换后的状态
#[tauri::command]
fn toggle_on_top(window: WebviewWindow, state: tauri::State<'_, AppState>) -> Result<bool, String> {
    let mut cur = state.on_top.lock().unwrap();
    let next = !*cur;
    window.set_always_on_top(next).map_err(|e| e.to_string())?;
    *cur = next;
    Ok(next)
}

/// 隐藏到托盘
#[tauri::command]
fn hide_to_tray(window: WebviewWindow) {
    let _ = window.hide();
}

/// 最小化窗口
#[tauri::command]
fn minimize_window(window: WebviewWindow) {
    let _ = window.minimize();
}

/// 退出应用
#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// 显示 / 隐藏主窗口（供托盘与快捷键复用）
fn toggle_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 单实例：再次启动时不新开进程，而是把已有窗口显示并置于最前。
        // 该插件必须第一个注册。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        // 全局快捷键 Ctrl+Alt+B：呼出 / 隐藏
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_window(app);
                    }
                })
                .build(),
        )
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            query_api,
            fit_size,
            toggle_on_top,
            hide_to_tray,
            minimize_window,
            quit_app
        ])
        .setup(|app| {
            // 系统托盘：显示 / 隐藏、退出
            let show = MenuItem::with_id(app, "show", "显示 / 隐藏", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("松江微公交")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => toggle_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // 左键单击托盘图标：显示 / 隐藏
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // 启动时贴到屏幕右上角
            if let Some(win) = app.get_webview_window("main") {
                let _ = place_top_right(&win);
            }

            // 注册全局快捷键 Ctrl+Alt+B（若已被占用则跳过，不阻断启动）
            let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyB);
            if let Err(e) = app.global_shortcut().register(shortcut) {
                eprintln!("全局快捷键注册失败（可能被占用）：{e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // 点关闭按钮时隐藏到托盘，而不是退出
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
