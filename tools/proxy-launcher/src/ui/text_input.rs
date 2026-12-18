use crate::theme::{self, c, ca};
use gpui::prelude::FluentBuilder;
use gpui::*;
use std::ops::Range;

/// Lightweight, self-contained GPUI 0.3 text input with full Windows IME,
/// UTF-16 <-> UTF-8 safe indexing, clipboard copy/paste, and selection support.
pub struct TextInput {
    focus_handle: FocusHandle,
    value: String,
    placeholder: String,
    selected_range: Range<usize>, // UTF-8 byte offsets
    marked_range: Option<Range<usize>>,
    last_bounds: Option<Bounds<Pixels>>,
}

impl TextInput {
    pub fn new(
        cx: &mut Context<Self>,
        placeholder: impl Into<String>,
        initial: impl Into<String>,
    ) -> Self {
        let value = initial.into();
        let len = value.len();
        Self {
            focus_handle: cx.focus_handle(),
            value,
            placeholder: placeholder.into(),
            selected_range: len..len,
            marked_range: None,
            last_bounds: None,
        }
    }

    pub fn text(&self) -> &str {
        &self.value
    }

    pub fn set_text(&mut self, text: impl Into<String>, cx: &mut Context<Self>) {
        self.value = text.into();
        let len = self.value.len();
        self.selected_range = len..len;
        self.marked_range = None;
        cx.notify();
    }

    fn utf8_to_utf16(&self, offset: usize) -> usize {
        let clamped = self.clamp_char_boundary(offset);
        self.value[..clamped].encode_utf16().count()
    }

    fn utf16_to_utf8(&self, utf16_offset: usize) -> usize {
        let mut u16_count = 0usize;
        for (byte_idx, ch) in self.value.char_indices() {
            if u16_count >= utf16_offset {
                return byte_idx;
            }
            u16_count += ch.len_utf16();
        }
        self.value.len()
    }

    fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.utf8_to_utf16(range.start)..self.utf8_to_utf16(range.end)
    }

    fn range_from_utf16(&self, range: &Range<usize>) -> Range<usize> {
        let s = self.utf16_to_utf8(range.start);
        let e = self.utf16_to_utf8(range.end);
        if s <= e { s..e } else { e..s }
    }

    fn clamp_char_boundary(&self, idx: usize) -> usize {
        let mut i = idx.min(self.value.len());
        while i > 0 && !self.value.is_char_boundary(i) {
            i -= 1;
        }
        i
    }

    fn prev_char_boundary(&self, idx: usize) -> usize {
        let idx = self.clamp_char_boundary(idx);
        if idx == 0 {
            return 0;
        }
        self.value[..idx]
            .char_indices()
            .next_back()
            .map(|(i, _)| i)
            .unwrap_or(0)
    }

    fn next_char_boundary(&self, idx: usize) -> usize {
        let idx = self.clamp_char_boundary(idx);
        if idx >= self.value.len() {
            return self.value.len();
        }
        self.value[idx..]
            .chars()
            .next()
            .map(|c| idx + c.len_utf8())
            .unwrap_or(self.value.len())
    }

    fn replace_utf8_range(&mut self, range: Range<usize>, new_text: &str) {
        let start = self.clamp_char_boundary(range.start);
        let end = self.clamp_char_boundary(range.end).max(start);
        self.value.replace_range(start..end, new_text);
        let cursor = start + new_text.len();
        self.selected_range = cursor..cursor;
        self.marked_range = None;
    }

    fn handle_key_down(
        &mut self,
        event: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = event.keystroke.key.as_str();
        let ctrl = event.keystroke.modifiers.control || event.keystroke.modifiers.platform;
        let shift = event.keystroke.modifiers.shift;

        if ctrl {
            match key {
                "a" | "A" => {
                    self.selected_range = 0..self.value.len();
                    cx.notify();
                    cx.stop_propagation();
                    return;
                }
                "c" | "C" => {
                    if !self.selected_range.is_empty() {
                        let sel = &self.value[self.selected_range.clone()];
                        cx.write_to_clipboard(ClipboardItem::new_string(sel.to_string()));
                    }
                    cx.stop_propagation();
                    return;
                }
                "x" | "X" => {
                    if !self.selected_range.is_empty() {
                        let sel = self.value[self.selected_range.clone()].to_string();
                        cx.write_to_clipboard(ClipboardItem::new_string(sel));
                        let r = self.selected_range.clone();
                        self.replace_utf8_range(r, "");
                        cx.notify();
                    }
                    cx.stop_propagation();
                    return;
                }
                "v" | "V" => {
                    if let Some(item) = cx.read_from_clipboard() {
                        if let Some(text) = item.text() {
                            let clean = text.replace(['\r', '\n'], "");
                            let r = self.selected_range.clone();
                            self.replace_utf8_range(r, &clean);
                            cx.notify();
                        }
                    }
                    cx.stop_propagation();
                    return;
                }
                _ => {}
            }
        }

        match key {
            "backspace" => {
                if !self.selected_range.is_empty() {
                    let r = self.selected_range.clone();
                    self.replace_utf8_range(r, "");
                } else if self.selected_range.start > 0 {
                    let prev = self.prev_char_boundary(self.selected_range.start);
                    let end = self.selected_range.start;
                    self.replace_utf8_range(prev..end, "");
                }
                cx.notify();
                cx.stop_propagation();
            }
            "delete" => {
                if !self.selected_range.is_empty() {
                    let r = self.selected_range.clone();
                    self.replace_utf8_range(r, "");
                } else if self.selected_range.end < self.value.len() {
                    let start = self.selected_range.end;
                    let next = self.next_char_boundary(start);
                    self.replace_utf8_range(start..next, "");
                }
                cx.notify();
                cx.stop_propagation();
            }
            "left" => {
                let target = if !self.selected_range.is_empty() && !shift {
                    self.selected_range.start
                } else {
                    self.prev_char_boundary(self.selected_range.start)
                };
                if shift {
                    self.selected_range.start = target;
                } else {
                    self.selected_range = target..target;
                }
                cx.notify();
                cx.stop_propagation();
            }
            "right" => {
                let target = if !self.selected_range.is_empty() && !shift {
                    self.selected_range.end
                } else {
                    self.next_char_boundary(self.selected_range.end)
                };
                if shift {
                    self.selected_range.end = target;
                } else {
                    self.selected_range = target..target;
                }
                cx.notify();
                cx.stop_propagation();
            }
            "home" => {
                if shift {
                    self.selected_range.start = 0;
                } else {
                    self.selected_range = 0..0;
                }
                cx.notify();
                cx.stop_propagation();
            }
            "end" => {
                let len = self.value.len();
                if shift {
                    self.selected_range.end = len;
                } else {
                    self.selected_range = len..len;
                }
                cx.notify();
                cx.stop_propagation();
            }
            "escape" => {
                window.blur(cx);
                cx.notify();
                cx.stop_propagation();
            }
            _ => {}
        }
    }
}

impl Focusable for TextInput {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl EntityInputHandler for TextInput {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.range_from_utf16(&range_utf16);
        *adjusted_range = Some(self.range_to_utf16(&range));
        Some(self.value[range].to_string())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.range_to_utf16(&self.selected_range),
            reversed: false,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.marked_range.as_ref().map(|r| self.range_to_utf16(r))
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.marked_range = None;
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.marked_range.clone())
            .unwrap_or_else(|| self.selected_range.clone());
        let clean = new_text.replace(['\r', '\n'], "");
        self.replace_utf8_range(range, &clean);
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.marked_range.clone())
            .unwrap_or_else(|| self.selected_range.clone());
        let start = self.clamp_char_boundary(range.start);
        let end = self.clamp_char_boundary(range.end).max(start);
        self.value.replace_range(start..end, new_text);
        if !new_text.is_empty() {
            self.marked_range = Some(start..start + new_text.len());
        } else {
            self.marked_range = None;
        }
        self.selected_range = new_selected_range_utf16
            .as_ref()
            .map(|r| {
                let rel = self.range_from_utf16(&(
                    self.utf8_to_utf16(start) + r.start..self.utf8_to_utf16(start) + r.end
                ));
                rel
            })
            .unwrap_or(start + new_text.len()..start + new_text.len());
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        _range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        Some(element_bounds)
    }

    fn character_index_for_point(
        &mut self,
        _point: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.utf8_to_utf16(self.value.len()))
    }
}

impl Render for TextInput {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let is_focused = self.focus_handle.is_focused(window);
        let entity = cx.entity().clone();
        let entity_pre = entity.clone();
        let focus_handle = self.focus_handle.clone();

        let is_empty = self.value.is_empty();
        let border_col = if is_focused {
            c(theme::ACCENT)
        } else {
            c(theme::INPUT_BORDER)
        };

        let sel_start = self.clamp_char_boundary(self.selected_range.start);
        let sel_end = self.clamp_char_boundary(self.selected_range.end);
        let before = self.value[..sel_start].to_string();
        let selected = self.value[sel_start..sel_end].to_string();
        let after = self.value[sel_end..].to_string();
        let placeholder = self.placeholder.clone();

        div()
            .relative()
            .w_full()
            .min_w_0()
            .h(px(30.0))
            .px(px(11.0))
            .flex()
            .items_center()
            .bg(c(theme::INPUT_BG))
            .border_1()
            .border_color(border_col)
            .rounded(px(8.0))
            .text_size(px(13.0))
            .overflow_hidden()
            .track_focus(&self.focus_handle)
            .cursor_text()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, window, cx| {
                    window.focus(&this.focus_handle, cx);
                    let len = this.value.len();
                    this.selected_range = len..len;
                    cx.notify();
                    cx.stop_propagation();
                }),
            )
            .on_key_down(cx.listener(Self::handle_key_down))
            // Invisible full-bleed canvas to bind OS IME input handler during paint
            .child(
                canvas(
                    move |bounds, _window, cx| {
                        entity_pre.update(cx, |this, _| {
                            this.last_bounds = Some(bounds);
                        });
                        bounds
                    },
                    move |bounds, _, window, cx| {
                        window.handle_input(
                            &focus_handle,
                            ElementInputHandler::new(bounds, entity.clone()),
                            cx,
                        );
                    },
                )
                .absolute()
                .inset_0(),
            )
            .child(if is_empty {
                div()
                    .flex()
                    .items_center()
                    .text_color(c(theme::DIM))
                    .when(is_focused, |d| {
                        d.child(div().w(px(1.5)).h(px(15.0)).bg(c(theme::ACCENT)).mr(px(1.0)))
                    })
                    .child(placeholder)
            } else {
                div()
                    .flex()
                    .items_center()
                    .whitespace_nowrap()
                    .text_color(c(theme::FG))
                    .child(before)
                    .when(!selected.is_empty(), |d| {
                        d.child(
                            div()
                                .bg(ca(theme::ACCENT, 0x26))
                                .text_color(c(theme::FG))
                                .child(selected),
                        )
                    })
                    .when(is_focused && sel_start == sel_end, |d| {
                        d.child(div().w(px(1.5)).h(px(15.0)).bg(c(theme::ACCENT)))
                    })
                    .child(after)
            })
    }
}
