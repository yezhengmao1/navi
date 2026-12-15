use gpui::{Rgba, rgb, rgba};

/// Obsidian Glass & Electric Indigo — crisp modern developer dark palette
pub const CHROME: u32 = 0x090b10;
pub const BG: u32 = 0x0c0f16;
pub const SIDEBAR: u32 = 0x10141e;
pub const SURFACE: u32 = 0x151a27;
pub const SURFACE_HOVER: u32 = 0x192030;
pub const RAISED: u32 = 0x1b2233;
pub const HOVER: u32 = 0x222b40;
pub const SELECTED: u32 = 0x192138;

pub const BORDER: u32 = 0x1f2739;
pub const BORDER_STRONG: u32 = 0x2d374f;
pub const INPUT_BG: u32 = 0x0a0d14;
pub const INPUT_BORDER: u32 = 0x2a344a;

pub const FG: u32 = 0xf4f7fc;
pub const MUTED: u32 = 0x9aa6be;
pub const DIM: u32 = 0x64718b;

pub const ACCENT: u32 = 0x6366f1;
pub const ACCENT_HOVER: u32 = 0x7578f8;
pub const ACCENT_SOFT: u32 = 0x818cf8;
pub const ACCENT_FG: u32 = 0xffffff;

pub const CYAN: u32 = 0x38bdf8;
pub const GREEN: u32 = 0x22c55e;
pub const AMBER: u32 = 0xf59e0b;
pub const RED: u32 = 0xf43f5e;
pub const VIOLET: u32 = 0xa78bfa;

pub fn c(hex: u32) -> Rgba {
    rgb(hex)
}

pub fn ca(hex: u32, alpha: u8) -> Rgba {
    rgba((hex << 8) | (alpha as u32))
}
