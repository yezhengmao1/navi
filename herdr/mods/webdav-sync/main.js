import { View, div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState } from "gpui-base";
import { theme, props, checking, closeOverlay } from "herdr";
import {
  DEFAULT_CONFIG,
  loadWebDavConfig,
  saveWebDavConfig,
  testWebDavConnection,
  runWebDavSync,
  withAlpha,
} from "./webdav.js";

function fmtTime(ts) {
  if (!ts) return "从未同步";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export default class WebDavSyncView extends View {
  init(_props, cx) {
    this.given = props() ?? {};
    this.handle = cx.focus_handle();
    this.cfg = { ...DEFAULT_CONFIG };
    this.busy = false;
    this.busyLabel = "";
    this.status = null; // { kind: "ok" | "err" | "info", text: string }
    this.logs = [];
    this.showPass = false;

    this.urlInput = InputState.new({ placeholder: "https://dav.jianguoyun.com/dav 或 https://alist.example.com/dav", value: "" });
    this.dirInput = InputState.new({ placeholder: "herdr-sync", value: "herdr-sync" });
    this.userInput = InputState.new({ placeholder: "WebDAV 用户名 / 邮箱", value: "" });
    this.passInput = InputState.new({ placeholder: "密码或应用专用密码（仅存本机 webdav.secret.json）", value: "" });
    this.passInput.set_masked(true);

    if (!checking()) {
      this.handle.focus();
      cx.spawn(async (cx) => {
        const cfg = await loadWebDavConfig();
        this.cfg = cfg;
        this.urlInput.set_value(cfg.url || "");
        this.dirInput.set_value(cfg.remoteDir || "herdr-sync");
        this.userInput.set_value(cfg.username || "");
        this.passInput.set_value(cfg.password || "");
        cx.notify();
      });
    }
  }

  close() {
    this.urlInput?.release();
    this.dirInput?.release();
    this.userInput?.release();
    this.passInput?.release();
  }

  collectConfig() {
    return {
      ...this.cfg,
      url: (this.urlInput.value() || "").trim(),
      remoteDir: (this.dirInput.value() || "herdr-sync").trim(),
      username: (this.userInput.value() || "").trim(),
      password: this.passInput.value() || "",
    };
  }

  applyPreset(url, dir, cx) {
    this.urlInput.set_value(url);
    if (dir) this.dirInput.set_value(dir);
    this.status = { kind: "info", text: "已填入预设地址，请填写账号与密码后测试连接" };
    cx.notify();
  }

  doSave(cx) {
    if (this.busy) return;
    const next = this.collectConfig();
    cx.spawn(async (cx) => {
      try {
        this.cfg = await saveWebDavConfig(next);
        this.status = { kind: "ok", text: "配置已保存到 ~/.config/herdr-app/webdav.secret.json" };
      } catch (e) {
        this.status = { kind: "err", text: `保存失败: ${e?.message || e}` };
      } finally {
        cx.notify();
      }
    });
  }

  doTest(cx) {
    if (this.busy) return;
    const next = this.collectConfig();
    this.busy = true;
    this.busyLabel = "正在测试 WebDAV 连接…";
    this.status = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        this.cfg = await saveWebDavConfig(next);
        const r = await testWebDavConnection(this.cfg);
        this.status = { kind: "ok", text: `连接成功 (HTTP ${r.status})，可以直接开始同步` };
      } catch (e) {
        this.status = { kind: "err", text: e?.message || String(e) };
      } finally {
        this.busy = false;
        this.busyLabel = "";
        cx.notify();
      }
    });
  }

  doSync(mode, cx) {
    if (this.busy) return;
    const next = this.collectConfig();
    this.busy = true;
    this.busyLabel = mode === "push" ? "正在上传到 WebDAV…" : mode === "pull" ? "正在从 WebDAV 拉取…" : "正在双向同步…";
    this.status = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        this.cfg = await saveWebDavConfig(next);
        const res = await runWebDavSync(this.cfg, mode);
        this.cfg = res.config;
        this.logs = res.logs;
        this.status = { kind: "ok", text: `${this.cfg.lastStatus} · ${fmtTime(this.cfg.lastSyncAt)}` };
      } catch (e) {
        this.status = { kind: "err", text: e?.message || String(e) };
      } finally {
        this.busy = false;
        this.busyLabel = "";
        cx.notify();
      }
    });
  }

  btn(id, label, primary, disabled, onClick, t) {
    return div()
      .id(id)
      .px(10)
      .h(28)
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_size(12)
      .when(primary && !disabled, (el) => el.bg(t.accent).text_color(t.accent_foreground).font_semibold().cursor_pointer())
      .when(!primary && !disabled, (el) =>
        el.bg(withAlpha(t.raised || t.hover, "cc"))
          .text_color(t.foreground)
          .border_1()
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
      )
      .when(disabled, (el) => el.bg(withAlpha(t.raised || t.hover, "66")).text_color(t.dim).opacity(0.5))
      .when(!disabled, (el) => el.on_click(onClick))
      .child(label);
  }

  checkRow(id, key, label, desc, t, cx) {
    const on = Boolean(this.cfg[key]);
    return h_flex()
      .id(id)
      .flex_1()
      .min_w(0)
      .px(10)
      .py(8)
      .gap(8)
      .items_center()
      .rounded(7)
      .cursor_pointer()
      .bg(t.surface || t.chrome)
      .border_1()
      .border_color(on ? withAlpha(t.accent, "66") : t.border)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.cfg[key] = !this.cfg[key];
        cx.notify();
      })
      .child(
        div()
          .w(15)
          .h(15)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(4)
          .border_1()
          .border_color(on ? t.accent : t.border)
          .when(on, (el) => el.bg(t.accent).text_color(t.accent_foreground))
          .text_size(10.5)
          .child(on ? "✓" : "")
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(1)
          .child(div().truncate().text_size(12).font_medium().child(label))
          .child(div().truncate().text_size(10.5).text_color(t.dim).child(desc))
      );
  }

  field(label, inputState, t, extra = null) {
    return v_flex()
      .gap(4)
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(div().text_size(11.5).font_medium().text_color(t.muted).child(label))
          .when(Boolean(extra), (el) => el.child(extra))
      )
      .child(
        div()
          .w_full()
          .h(32)
          .px(10)
          .rounded(6)
          .bg(t.surface || t.chrome)
          .border_1()
          .border_color(t.input || t.border)
          .child(Input.new(inputState).size_full().text_size(12.5).text_color(t.foreground))
      );
  }

  render(cx) {
    const t = theme();
    const isOverlay = Boolean(this.given?.overlay);
    const statusCol =
      this.status?.kind === "err" ? t.ansi1 : this.status?.kind === "ok" ? t.ansi2 : t.accent;

    return v_flex()
      .id("webdav-sync-root")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e) => {
        if ((e?.key || "").toLowerCase() === "escape" && isOverlay) closeOverlay(this.given.overlay);
      })
      .when(isOverlay, (el) => el.rounded(10).border_1().border_color(t.border))
      .child(
        h_flex()
          .h(44)
          .flex_none()
          .px(16)
          .gap(10)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .child(
            div()
              .px(6)
              .py(2)
              .rounded(4)
              .text_size(10.5)
              .font_semibold()
              .bg(withAlpha(t.accent, "28"))
              .text_color(t.accent)
              .child("DAV")
          )
          .child(div().font_semibold().text_size(13.5).child("Herdr WebDAV 全量同步"))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_right()
              .text_size(11.5)
              .text_color(t.dim)
              .child(this.busy ? this.busyLabel : `上次同步: ${fmtTime(this.cfg.lastSyncAt)}`)
          )
          .when(isOverlay, (el) => el.child(this.btn("dav-close", "×", false, false, () => closeOverlay(this.given.overlay), t)))
      )
      .child(
        v_flex()
          .id("webdav-body")
          .flex_1()
          .w_full()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(16)
          .gap(14)
          .child(
            v_flex()
              .gap(10)
              .child(
                h_flex()
                  .justify_between()
                  .items_center()
                  .child(div().text_size(12.5).font_semibold().child("服务器配置"))
                  .child(
                    h_flex()
                      .gap(6)
                      .child(this.btn("preset-alist", "填入 AList", false, this.busy, (_e, cx) => this.applyPreset("http://127.0.0.1:5244/dav", "herdr-sync", cx), t))
                      .child(this.btn("preset-nut", "填入坚果云", false, this.busy, (_e, cx) => this.applyPreset("https://dav.jianguoyun.com/dav", "herdr-sync", cx), t))
                  )
              )
              .child(this.field("WebDAV 地址", this.urlInput, t))
              .child(
                h_flex()
                  .gap(10)
                  .child(div().flex_1().min_w(0).child(this.field("远端目录", this.dirInput, t)))
                  .child(div().flex_1().min_w(0).child(this.field("用户名", this.userInput, t)))
              )
              .child(
                this.field(
                  "密码 / 应用专用密码",
                  this.passInput,
                  t,
                  h_flex()
                    .gap(8)
                    .items_center()
                    .child(div().text_size(11).text_color(t.dim).child("仅存本机，不上传云端 / 不进 Git"))
                    .child(
                      div()
                        .id("dav-toggle-pass")
                        .px(6)
                        .py(1)
                        .rounded(4)
                        .text_size(11)
                        .text_color(t.accent)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          this.showPass = !this.showPass;
                          this.passInput.set_masked(!this.showPass);
                          cx.notify();
                        })
                        .child(this.showPass ? "隐藏密码" : "显示密码")
                    )
                )
              )
          )
          .child(
            v_flex()
              .gap(8)
              .child(div().text_size(12.5).font_semibold().child("同步范围（全量同步 Herdr 环境，不绑定单一插件）"))
              .child(
                h_flex()
                  .gap(8)
                  .child(this.checkRow("chk-mods", "syncMods", "自定义插件 (mods/)", "非官方插件打包增量同步，跳过缓存与 .d.ts", t, cx))
                  .child(this.checkRow("chk-layouts", "syncLayouts", "布局与主题 (layouts/ & themes/)", "同步 main-custom.json 与个人主题", t, cx))
              )
              .child(
                h_flex()
                  .gap(8)
                  .child(this.checkRow("chk-keys", "syncKeys", "快捷键 (keys.json)", "双向合并，拉取前自动备份 .bak", t, cx))
                  .child(this.checkRow("chk-settings", "syncSettings", "外观与偏好 (settings & 配色)", "保留各机独立 core / wsl 路径", t, cx))
              )
              .child(
                h_flex()
                  .gap(8)
                  .child(this.checkRow("chk-memos", "syncMemos", "备忘录 (memos.json)", "按更新时间双向合并，含跨设备删除同步", t, cx))
                  .child(this.checkRow("chk-auto", "autoSync", "备忘录自动后台同步", "保存备忘 3 秒后静默推送 memos.json", t, cx))
              )
          )
          .when(Boolean(this.status), (el) =>
            el.child(
              div()
                .px(12)
                .py(8)
                .rounded(7)
                .bg(withAlpha(statusCol, "1a"))
                .border_1()
                .border_color(withAlpha(statusCol, "55"))
                .text_size(12)
                .text_color(statusCol)
                .child(this.status.text)
            )
          )
          .when(this.logs.length > 0, (el) =>
            el.child(
              v_flex()
                .p(10)
                .gap(4)
                .rounded(7)
                .bg(t.surface || t.chrome)
                .border_1()
                .border_color(t.border)
                .child(div().text_size(11.5).font_semibold().text_color(t.muted).child("最近同步明细"))
                .children(this.logs.map((line, i) => div().id(`dav-log-${i}`).text_size(11.5).text_color(t.foreground).child(`• ${line}`)))
            )
          )
      )
      .child(
        h_flex()
          .h(52)
          .flex_none()
          .px(16)
          .gap(8)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_t(1)
          .border_color(t.border)
          .child(
            h_flex()
              .gap(8)
              .child(this.btn("dav-save", "保存配置", false, this.busy, (_e, cx) => this.doSave(cx), t))
              .child(this.btn("dav-test", "测试连接", false, this.busy, (_e, cx) => this.doTest(cx), t))
          )
          .child(
            h_flex()
              .gap(8)
              .child(this.btn("dav-pull", "仅拉取", false, this.busy, (_e, cx) => this.doSync("pull", cx), t))
              .child(this.btn("dav-push", "仅上传", false, this.busy, (_e, cx) => this.doSync("push", cx), t))
              .child(this.btn("dav-sync", this.busy ? "同步中…" : "双向同步", true, this.busy, (_e, cx) => this.doSync("both", cx), t))
          )
      );
  }
}
