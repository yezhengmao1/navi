import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export const AGY_REVIEW_EVENT = 'safety-guard:agy-reviewer';
export type AgyReviewer = (call: unknown, cwd: string, reviewEdit: (change: string) => Promise<boolean>, explain?: (reason: string) => void) => Promise<boolean>;
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const keys = (x: Record<string, unknown>, allowed: string[]) => Object.keys(x).every(k => allowed.includes(k));
const source = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|cc|cpp|c|h|hpp|md|txt)$/i;

/** Positive proof only: unknown fields, multiple targets and inconsistent ACP descriptions go to a human. */
export function agyReviewer(sensitive: (path: string) => string | null): AgyReviewer {
  return async (call, cwd, reviewEdit, explain) => {
    const ask = (reason: string) => { explain?.(reason); return false; };
    try {
      if (!record(call)) return ask('缺少操作描述');
      const unknown = Object.keys(call).find(k => !['sessionUpdate','toolCallId','title','kind','status','locations','rawInput','content'].includes(k));
      if (unknown !== undefined) return ask('未识别的操作字段：' + (/^[\w.-]{1,32}$/.test(unknown) ? unknown : '未知字段'));
      if ('sessionUpdate' in call && call.sessionUpdate !== 'tool_call') return ask('不是初始工具调用');
      if (call.content !== undefined && !(Array.isArray(call.content) && !call.content.length)) return ask('请求含额外操作内容，不能只依据参数放行');
      if (!record(call.rawInput)) return ask('缺少可分析的 rawInput 参数');
      const input = call.rawInput;
      if (call.kind === 'execute') {
        // Literal, argument-free diagnostics. No shell operators, arguments supplied by the model, or cwd overrides.
        const command = input.command ?? input.CommandLine;
        return keys(input, [input.command !== undefined ? 'command' : 'CommandLine','Cwd','WaitMsBeforeAsync','SafeToAutoRun']) &&
          (input.Cwd === undefined || input.Cwd === cwd) && (call.locations === undefined || Array.isArray(call.locations) && !call.locations.length) &&
          typeof command === 'string' && ['pwd','pwd -P','uname -s','uname -m'].includes(command) || ask('命令、参数或工作目录不符合只读诊断规则');
      }
      if (call.kind !== 'read' && call.kind !== 'edit') return ask('此工具类型不在自动审批范围');
      const pathKey = ['path','AbsolutePath','TargetFile'].filter(k => Object.hasOwn(input,k));
      if (pathKey.length !== 1) return ask('无法确定唯一目标路径');
      const name = input[pathKey[0]];
      if (typeof name !== 'string' || !name || /[\p{Cc}\p{Cf}\\~$*?]/u.test(name) || name.split('/').includes('..')) return ask('路径格式不明确或包含父目录');
      const root = realpathSync(cwd), target = resolve(root,name), rel = relative(root,target);
      if (!rel || isAbsolute(rel) || rel.split(sep).some(p => p.startsWith('.') || /^(node_modules|vendor|dist|build)$/i.test(p)) ||
          !source.test(rel) || sensitive(target) || /secret|credential|password|token|private[-_]?key/i.test(rel)) return ask('目标不在允许的工作区源码范围或属于敏感路径');
      if (call.locations !== undefined && !(Array.isArray(call.locations) && call.locations.every(loc => record(loc) &&
          keys(loc,['path','line']) && typeof loc.path === 'string' && resolve(root,loc.path) === target))) return ask('locations 与操作目标不一致或不能验证');
      // Do not follow links (including ancestor directories), devices or multiply linked files.
      if (realpathSync(dirname(target)) !== dirname(target)) return ask('目标目录经过符号链接');
      let stat;
      try { stat = lstatSync(target); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return ask('无法验证文件状态'); }
      if (stat && (!stat.isFile() || stat.nlink !== 1)) return ask('目标不是普通单链接文件');
      if (call.kind === 'read') return !!stat && keys(input,[pathKey[0],'StartLine','EndLine','offset','limit']) &&
        Object.entries(input).every(([k,v]) => k === pathKey[0] || typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) || ask('读取目标不存在或读取参数不在允许范围');
      if (!stat) {
        // A bounded new plain-text note, explicitly not allowed to overwrite an existing file.
        return /^docs\/.*\.(?:md|txt)$/i.test(rel) && keys(input,[pathKey[0],'CodeContent','Overwrite']) &&
          input.Overwrite === false && typeof input.CodeContent === 'string' && input.CodeContent.length <= 4096 || ask('新建文件不符合小型文档且不覆盖的规则');
      }
      if (!/^(src|lib|tests|docs)\//.test(rel) || stat.mode & 0o111 || /(?:^|\/)(?:__init__|conftest|setup|sitecustomize|.*config)\./i.test(rel)) return ask('自动审查编辑仅限 src/lib/tests/docs 下的非入口、非配置、非可执行文件');
      // Never send ambiguous commands, whole-file overwrites or arbitrary tool metadata to the model.
      if (!keys(input,[pathKey[0],'TargetContent','ReplacementContent','StartLine','EndLine','AllowMultiple']) ||
          input.AllowMultiple !== false || typeof input.TargetContent !== 'string' || !input.TargetContent.trim() ||
          typeof input.ReplacementContent !== 'string' || !input.ReplacementContent.trim() ||
          input.TargetContent.length + input.ReplacementContent.length > 4096) return ask('不是已支持的单次、小范围精确替换');
      const change = JSON.stringify({path:rel, before:input.TargetContent, after:input.ReplacementContent});
      if (/password|secret|credential|api.?key|access.?token|PRIVATE KEY|https?:\/\//i.test(change)) return ask('变更可能包含敏感信息，未发送给审查模型');
      return await reviewEdit(change) === true || ask('审查模型不可用或未明确判定低风险');
    } catch { return ask('无法验证文件状态或审查失败'); }
  };
}
