#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod launcher;
mod theme;
mod tray;
mod tunnel;
mod ui;

use crate::tray::win32;
use crate::ui::app_view::NaviProxyView;
use gpui::*;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

const WINDOW_TITLE: &str = "Navi Proxy";

fn extract_hwnd(window: &Window) -> isize {
    if let Ok(handle) = HasWindowHandle::window_handle(window) {
        if let RawWindowHandle::Win32(win32_handle) = handle.as_raw() {
            return win32_handle.hwnd.get();
        }
    }
    0
}

fn main() {
    // Single-instance check: if already running (even minimized in system tray),
    // restore the existing window and exit immediately.
    if !win32::acquire_single_instance(WINDOW_TITLE) {
        return;
    }

    gpui_platform::application().run(|cx: &mut App| {
        let (win_w, win_h) = match cx.primary_display() {
            Some(display) => {
                let vis = display.visible_bounds().size;
                let vw: f32 = vis.width.into();
                let vh: f32 = vis.height.into();
                if vw > 100.0 && vh > 100.0 {
                    (
                        px((vw - 48.0).clamp(520.0, 940.0)),
                        px((vh - 72.0).clamp(400.0, 620.0)),
                    )
                } else {
                    (px(940.0), px(620.0))
                }
            }
            None => (px(940.0), px(620.0)),
        };
        let bounds = Bounds::centered(None, size(win_w, win_h), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some(WINDOW_TITLE.into()),
                appears_transparent: false,
                ..Default::default()
            }),
            window_min_size: Some(size(px(560.0), px(420.0))),
            ..Default::default()
        };

        cx.open_window(options, |window, cx| {
            let hwnd_raw = extract_hwnd(window);
            win32::style_native_window(hwnd_raw);
            let allow_quit = Arc::new(AtomicBool::new(false));
            let allow_quit_close = allow_quit.clone();

            // Clicking the window close (X) button hides to the bottom-right system tray
            // instead of killing active SSH tunnels.
            window.on_window_should_close(cx, move |_window, _cx| {
                if allow_quit_close.load(Ordering::SeqCst) {
                    true
                } else {
                    win32::hide_window(hwnd_raw);
                    false
                }
            });

            cx.new(|cx| NaviProxyView::new(hwnd_raw, allow_quit, window, cx))
        })
        .detach();
    });
}
