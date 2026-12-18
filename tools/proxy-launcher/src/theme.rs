use gpui::{Rgba, rgb, rgba};

/// Porcelain Daylight & Indigo Mist — airy, refined light developer palette
pub const CHROME: u32 = 0xfafbfd;
pub const BG: u32 = 0xf3f5f9;
pub const SIDEBAR: u32 = 0xf8f9fc;
pub const SURFACE: u32 = 0xffffff;
pub const SURFACE_HOVER: u32 = 0xf8faff;
pub const RAISED: u32 = 0xffffff;
pub const HOVER: u32 = 0xeef2f8;
pub const SELECTED: u32 = 0xeef2ff;

pub const BORDER: u32 = 0xe2e8f0;
pub const BORDER_STRONG: u32 = 0xcbd5e1;
pub const INPUT_BG: u32 = 0xf8fafc;
pub const INPUT_BORDER: u32 = 0xcbd5e1;

pub const FG: u32 = 0x0f172a;
pub const MUTED: u32 = 0x475569;
pub const DIM: u32 = 0x64748b;

pub const ACCENT: u32 = 0x4f46e5;
pub const ACCENT_HOVER: u32 = 0x4338ca;
pub const ACCENT_SOFT: u32 = 0x4f46e5;
pub const ACCENT_FG: u32 = 0xffffff;

pub const CYAN: u32 = 0x0284c7;
pub const GREEN: u32 = 0x16a34a;
pub const AMBER: u32 = 0xd97706;
pub const RED: u32 = 0xe11d48;
pub const VIOLET: u32 = 0x7c3aed;

pub const TOAST_OK_BG: u32 = 0xf0fdf4;
pub const TOAST_OK_FG: u32 = 0x15803d;
pub const TOAST_ERR_BG: u32 = 0xfff1f2;
pub const TOAST_ERR_FG: u32 = 0xbe123c;

pub const LOG_WARN_FG: u32 = 0xb45309;
pub const LOG_ERR_FG: u32 = 0xbe123c;

pub fn c(hex: u32) -> Rgba {
    rgb(hex)
}

pub fn ca(hex: u32, alpha: u8) -> Rgba {
    rgba((hex << 8) | (alpha as u32))
}
