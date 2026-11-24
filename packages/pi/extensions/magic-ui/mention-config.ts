import { lstatSync, readFileSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Read only the small alias map, never the referenced files. */
export function readMentionConfig(file: string, ctx: ExtensionContext, valid: (value: string) => boolean): [string, string][] {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 32 * 1024) throw new Error("须为不超过 32 KiB 的普通文件");
    const config = JSON.parse(readFileSync(file, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("须为别名到字符串的 JSON 对象");
    return Object.entries(config).map(([alias, value]) => {
      if (!/^[a-zA-Z0-9][\w.-]{0,63}$/.test(alias) || typeof value !== "string" ||
        !value.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) || !valid(value))
        throw new Error("别名或配置值无效");
      return [alias, value];
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      ctx.ui.notify(`无法加载 ${file}：${error instanceof SyntaxError ? "JSON 格式错误" : (error as Error).message}`, "warning");
    return [];
  }
}
