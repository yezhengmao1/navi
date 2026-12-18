use gpui::{Image, ImageFormat};
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppIconKind {
    Antigravity,
    Cursor,
    VsCode,
    Chrome,
    Edge,
    Terminal,
}

static ICON_ANTIGRAVITY: OnceLock<Arc<Image>> = OnceLock::new();
static ICON_CURSOR: OnceLock<Arc<Image>> = OnceLock::new();
static ICON_VSCODE: OnceLock<Arc<Image>> = OnceLock::new();
static ICON_CHROME: OnceLock<Arc<Image>> = OnceLock::new();
static ICON_EDGE: OnceLock<Arc<Image>> = OnceLock::new();
static ICON_TERMINAL: OnceLock<Arc<Image>> = OnceLock::new();

fn load_png(slot: &'static OnceLock<Arc<Image>>, bytes: &'static [u8]) -> Arc<Image> {
    slot.get_or_init(|| Arc::new(Image::from_bytes(ImageFormat::Png, bytes.to_vec())))
        .clone()
}

pub fn icon_image(kind: AppIconKind) -> Arc<Image> {
    match kind {
        AppIconKind::Antigravity => load_png(
            &ICON_ANTIGRAVITY,
            include_bytes!("../../assets/icons/antigravity.png"),
        ),
        AppIconKind::Cursor => load_png(
            &ICON_CURSOR,
            include_bytes!("../../assets/icons/cursor.png"),
        ),
        AppIconKind::VsCode => load_png(
            &ICON_VSCODE,
            include_bytes!("../../assets/icons/vscode.png"),
        ),
        AppIconKind::Chrome => load_png(
            &ICON_CHROME,
            include_bytes!("../../assets/icons/chrome.png"),
        ),
        AppIconKind::Edge => load_png(
            &ICON_EDGE,
            include_bytes!("../../assets/icons/edge.png"),
        ),
        AppIconKind::Terminal => load_png(
            &ICON_TERMINAL,
            include_bytes!("../../assets/icons/terminal.png"),
        ),
    }
}

pub fn detect_app_icon(name: &str, executable: &str) -> Option<AppIconKind> {
    let n = name.to_ascii_lowercase();
    let e = executable.to_ascii_lowercase();
    if n.contains("antigravity") || e.contains("antigravity") {
        Some(AppIconKind::Antigravity)
    } else if n.contains("cursor") || e.contains("cursor") {
        Some(AppIconKind::Cursor)
    } else if n.contains("vs code")
        || n.contains("vscode")
        || e.ends_with("code.exe")
        || e.contains("vs code")
    {
        Some(AppIconKind::VsCode)
    } else if n.contains("chrome") || e.contains("chrome") {
        Some(AppIconKind::Chrome)
    } else if n.contains("edge") || e.contains("msedge") {
        Some(AppIconKind::Edge)
    } else if n.contains("terminal")
        || n.contains("终端")
        || n.contains("shell")
        || e.ends_with("wt.exe")
        || e.contains("windowsterminal")
        || e.ends_with("pwsh.exe")
        || e.ends_with("powershell.exe")
        || e.ends_with("cmd.exe")
    {
        Some(AppIconKind::Terminal)
    } else {
        None
    }
}
