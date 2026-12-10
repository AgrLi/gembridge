import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

export const BUILTIN_SERVER_ID = 'workspace';
export const BUILTIN_SERVER_NAME = '内置本地工作区（开箱即用）';

const NATIVE_FILE_TOOL_NAMES = new Set(['glob', 'grep', 'inspect_local_file', 'replace']);
const RUN_COMMAND_TOOL_NAMES = new Set(['run_command', 'command_output', 'command_input', 'command_kill']);
const GB_DELEGATE_TOOL_NAMES = new Set(['gb_delegate']);
const GB_DELEGATE_TARGETS = new Set(['agy', 'codex', 'claude', 'dsh', 'grok']);
const GB_DELEGATE_ACTIONS = new Set(['send', 'ask', 'continue', 'observe', 'result', 'status', 'cancel']);
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__', '.turbo', '.cache']);

export const BUILTIN_TOOLS = Object.freeze([
  {
    name: 'list_files',
    description: '列出工作区目录下的文件与子目录（自动跳过 .git 和 node_modules）',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对或绝对目录路径，默认工作区根目录' },
        max_depth: { type: 'integer', description: '最大遍历深度（1~8，默认 3）' },
        max_entries: { type: 'integer', description: '最大返回条数（默认 200）' },
      },
    },
  },
  {
    name: 'glob',
    description: '按 glob 模式查找工作区文件；path 未提供时使用当前授权工作区根目录',
    annotations: { title: 'Match file paths', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'array', items: { type: 'string' }, description: 'glob 模式列表，例如 ["**/*.rs", "!tests/**"]；排除模式以 ! 开头' },
        path: { type: 'string', description: '扫描目录，必须位于授权工作区内；省略时使用当前授权工作区根目录' },
        filter_mode: { type: 'string', enum: ['ignore', 'all'], description: 'ignore（默认）仅遵循普通 .ignore；all 不过滤。两者均包含隐藏文件' },
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: '每页最大结果数（1~1000，默认 100）' },
        offset: { type: 'integer', minimum: 0, description: '跳过前 N 条结果' },
        output_mode: { type: 'string', enum: ['paths', 'details'], description: 'paths 返回路径（默认）；details 返回路径、字节数和修改时间' },
        sort: { type: 'string', enum: ['path', 'modified'], description: '按路径（默认）或最近修改时间排序' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep',
    description: '在授权工作区搜索正则表达式文本，支持文件类型、glob、上下文和多种输出模式',
    annotations: { title: 'Search file contents', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript 正则表达式（必填）' },
        path: { type: 'string', description: '扫描目录或文件，必须位于授权工作区内；省略时使用当前授权工作区根目录' },
        type: { type: 'string', description: '文件类型过滤器，例如 js、py、rust' },
        glob: { type: 'array', items: { type: 'string' }, description: '文件 glob 过滤列表，支持 ! 排除模式' },
        output_mode: { type: 'string', enum: ['files_with_matches', 'content', 'count', 'summary'], description: '输出模式，默认 files_with_matches' },
        case_insensitive: { type: 'boolean', description: '是否忽略大小写' },
        context: { type: 'integer', minimum: 0, description: '匹配行前后显示的上下文行数' },
        before_context: { type: 'integer', minimum: 0, description: '匹配行前显示的行数' },
        after_context: { type: 'integer', minimum: 0, description: '匹配行后显示的行数' },
        line_numbers: { type: 'boolean', description: 'content 模式显示行号' },
        only_matching: { type: 'boolean', description: 'content 模式仅输出匹配文本' },
        multiline: { type: 'boolean', description: '允许模式跨行匹配' },
        encoding: { type: 'string', description: '单文件目标编码；目录扫描请使用 fallback_encoding' },
        fallback_encoding: { type: 'string', description: '目录中无法自动识别编码的文件使用的回退编码' },
        head_limit: { type: 'integer', minimum: 0, description: '最大输出条目数，0 表示不限制条目数' },
        offset: { type: 'integer', minimum: 0, description: '跳过前 N 条结果' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'inspect_local_file',
    description: '检查授权工作区内的文本、图片、PDF 或原始字节；支持批量读取 1~32 个文本文件行段。file_path 与 files 必须且只能提供一个。',
    annotations: { title: 'Inspect local file', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '单个文本、图片、PDF 或任意文件的规范路径（与 files 互斥）' },
        files: { type: 'array', minItems: 1, maxItems: 32, description: '批量文本行段（1~32 项），与 file_path 互斥', items: { type: 'object', properties: { path: { type: 'string', description: '授权工作区内的文本文件路径' }, offset: { type: 'integer', minimum: 1, description: '起始行号（从 1 开始）' }, limit: { type: 'integer', minimum: 1, description: '读取行数' }, encoding: { type: 'string', description: '源文件编码' } }, required: ['path'] } },
        offset: { type: 'integer', minimum: 1, description: '单文件读取起始行号（从 1 开始）' },
        limit: { type: 'integer', minimum: 1, description: '文本单文件读取行数；批量时作为默认值' },
        encoding: { type: 'string', description: '文本文件源编码' },
        pages: { type: 'string', description: 'PDF 页码范围，例如 1-5、3 或 10-20' },
        pdf_mode: { type: 'string', enum: ['text', 'image'], description: 'PDF 返回文本（默认）或页面图片' },
        view: { type: 'string', enum: ['auto', 'hex'], description: '自动按文件类型检查（默认）或读取原始 Hex 字节' },
      },
    },
  },
  {
    name: 'git_status',
    description: '查看工作区 Git 分支与变更状态',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '工作区子目录（可选）' },
      },
    },
  },
  {
    name: 'git_diff',
    description: '查看工作区 Git Diff 改动详情',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '限定查看的文件或目录（可选）' },
        staged: { type: 'boolean', description: '是否查看暂存区 diff，默认 false' },
        cwd: { type: 'string', description: '工作区子目录（可选）' },
      },
    },
  },
  {
    name: 'git_log',
    description: '查看工作区最近的 Git 提交历史（只读）',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '返回条数（1~100，默认 15）' },
        path: { type: 'string', description: '限定查看指定文件或目录的提交历史（可选）' },
        stat: { type: 'boolean', description: '是否附带每次提交的文件变更统计，默认 false' },
        cwd: { type: 'string', description: '工作区子目录（可选）' },
      },
    },
  },
  {
    name: 'replace',
    description: '对授权工作区内的文件或目录按正则批量替换；支持 dry_run 预览、替换数上限及编码选项。会修改匹配文件。',
    annotations: { title: 'Batch replace file contents', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '必须存在且位于授权工作区内的文件或目录路径' },
        pattern: { type: 'string', description: 'JavaScript 正则表达式（必填）；使用 (?m) 开启逐行锚定' },
        replacement: { type: 'string', description: '替换文本；支持 $1/${name} 捕获组和 $$ 字面美元符号' },
        dry_run: { type: 'boolean', description: '仅预览匹配数量，不写入文件' },
        max_replacements: { type: 'integer', minimum: 0, description: '替换总数超过该值时拒绝写入' },
        glob: { type: 'array', items: { type: 'string' }, description: '目录目标文件 glob 过滤列表，支持 ! 排除模式' },
        literal: { type: 'boolean', description: '将 pattern 作为字面文本，而非正则表达式' },
        case_insensitive: { type: 'boolean', description: '忽略大小写匹配' },
        dot_all: { type: 'boolean', description: '让 . 匹配换行符' },
        encoding: { type: 'string', description: '单文件目标源编码' },
        fallback_encoding: { type: 'string', description: '目录目标中无法自动识别编码时使用的回退编码' },
      },
      required: ['path', 'pattern', 'replacement'],
    },
  },
  {
    name: 'edit_file',
    description: '精确局部替换文件内容（支持单处 old_text/new_text 或批量 edits 数组原子生效），支持 expected_revision 防误覆盖并返回 Diff',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        old_text: { type: 'string', description: '单处替换时的原文精确片段（与 edits 二选一）' },
        new_text: { type: 'string', description: '单处替换后的新文本（与 edits 二选一）' },
        edits: {
          type: 'array',
          description: '同一文件的多处批量替换列表（全部校验通过后一次性写入）',
          items: {
            type: 'object',
            properties: {
              old_text: { type: 'string', description: '要被替换的原文精确片段' },
              new_text: { type: 'string', description: '替换后的新文本' },
              replace_all: { type: 'boolean', description: '是否替换全部匹配项，默认 false' },
            },
            required: ['old_text', 'new_text'],
          },
        },
        expected_revision: { type: 'string', description: '文件当前内容的 revision 校验值（可选，用于防止覆盖并发修改）' },
        replace_all: { type: 'boolean', description: '单处模式是否替换全部匹配项，默认 false（仅允许唯一匹配）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: '新建文件或覆写文件内容（若文件已存在可传 expected_revision 校验）',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        content: { type: 'string', description: '完整文件内容' },
        expected_revision: { type: 'string', description: '覆盖已有文件时的修订校验值（可选）' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'move_file',
    description: '在授权工作区内重命名或移动文件/目录（自动创建目标父目录，默认不覆盖已存在目标）',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        from_path: { type: 'string', description: '源文件或目录路径' },
        to_path: { type: 'string', description: '目标文件或目录路径' },
        overwrite: { type: 'boolean', description: '目标已存在时是否允许覆盖，默认 false' },
      },
      required: ['from_path', 'to_path'],
    },
  },
  {
    name: 'delete_file',
    description: '删除授权工作区内的文件或目录（禁止删除工作区根目录；删除目录需显式设 recursive=true）',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '要删除的文件或目录路径' },
        recursive: { type: 'boolean', description: '删除目录时必须设为 true，默认 false' },
      },
      required: ['path'],
    },
  },
  {
    name: 'run_command',
    description: '在工作区目录内启动受控命令作业，完整输出落盘，支持后台运行与交互式 stdin',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 Shell 命令' },
        cwd: { type: 'string', description: '执行目录（必须位于授权工作区内，默认根目录）' },
        timeout_ms: { type: 'integer', description: '超时时间（毫秒，默认沿用配置）' },
        background: { type: 'boolean', description: '后台运行并立即返回，默认 false' },
        stdin: { type: 'string', description: '启动时写入标准输入的初始内容' },
      },
      required: ['command'],
    },
  },
  {
    name: 'command_output',
    description: '查询受控命令作业状态并分页读取完整 stdout/stderr 日志；省略 job_id 时列出最近作业',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: { type: 'object', properties: {
      job_id: { type: 'string' }, wait_ms: { type: 'integer', minimum: 0, maximum: 60000 },
      offset: { type: 'integer', minimum: 0, description: '日志字节偏移；返回 next_offset 供增量续读' },
      tail_lines: { type: 'integer', minimum: 1, description: '读取末尾行数（默认 100；与 offset 互斥）' },
    } },
  },
  {
    name: 'command_input',
    description: '向仍在运行的受控命令作业写入 stdin，可追加换行或关闭 stdin',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: { type: 'object', properties: {
      job_id: { type: 'string' }, input: { type: 'string' },
      append_newline: { type: 'boolean' }, close_stdin: { type: 'boolean' },
    }, required: ['job_id', 'input'] },
  },
  {
    name: 'command_kill',
    description: '终止仍在运行的受控命令作业及其子进程树',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
  },
  {
    name: 'gb_delegate',
    description: '直接将任务委派给本地 AI CLI：agy、codex、claude、dsh 或 grok。触发约定：当用户输入 /gb-agy、/gb-codex、/gb-claude、/gb-dsh、/gb-grok 时，直接调用本工具并设置对应 target。',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['send', 'ask', 'continue', 'observe', 'result', 'status', 'cancel'], default: 'send' },
        target: { type: 'string', enum: ['agy', 'codex', 'claude', 'dsh', 'grok'], description: 'send/ask 必填；continue 未提供 job_id 时可选' },
        prompt: { type: 'string', description: 'send/ask/continue 必填，通过 stdin 传递' },
        readonly: { type: 'boolean', default: true, description: '默认只读，显式 false 才允许可写执行' },
        model: { type: 'string', description: '目标 CLI 的模型名' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        job_id: { type: 'string', description: 'cancel 必填；continue 提供时指定任务，否则使用 --last；observe/result/status 可选' },
        wait: { type: 'boolean', default: true, description: 'true 时等待任务完成' },
        cwd: { type: 'string', description: '目标 CLI 执行目录，必须位于授权工作区内；默认根目录' },
        timeout_ms: { type: 'integer', minimum: 5000, maximum: 3600000, description: '子进程超时（毫秒）' },
      },
    },
  },
  {
    name: 'ast_grep',
    description: '使用 ast-grep 按语法树模式搜索或预览/执行代码改写',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: { type: 'object', properties: {
      pattern: { type: 'string' }, rewrite: { type: 'string' }, apply: { type: 'boolean' },
      lang: { type: 'string' }, path: { type: 'string' }, globs: { type: 'array', items: { type: 'string' } },
      context: { type: 'integer', minimum: 0, maximum: 20 }, max_results: { type: 'integer', minimum: 1, maximum: 500 },
    }, required: ['pattern'] },
  },
]);

export function uriToLocalPath(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) {
    try { return resolve(fileURLToPath(trimmed)); } catch { return ''; }
  }
  return resolve(trimmed);
}

function normalizePathKey(p) {
  const normalized = resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isInsideRoot(targetPath, rootPath) {
  const t = normalizePathKey(targetPath);
  const r = normalizePathKey(rootPath);
  if (t === r) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return t.startsWith(r + sep);
}

function computeRevision(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

function buildCompactDiff(relPath, beforeText, afterText) {
  const before = beforeText.split(/\r?\n/);
  const after = afterText.split(/\r?\n/);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) suffix++;
  const ctxStart = Math.max(0, prefix - 2);
  const beforeEnd = Math.min(before.length, before.length - suffix + 2);
  const afterEnd = Math.min(after.length, after.length - suffix + 2);
  const lines = [`--- a/${relPath}`, `+++ b/${relPath}`, `@@ -${ctxStart + 1},${beforeEnd - ctxStart} +${ctxStart + 1},${afterEnd - ctxStart} @@`];
  for (let i = ctxStart; i < prefix; i++) lines.push(` ${before[i]}`);
  for (let i = prefix; i < before.length - suffix; i++) lines.push(`-${before[i]}`);
  for (let i = prefix; i < after.length - suffix; i++) lines.push(`+${after[i]}`);
  for (let i = before.length - suffix; i < beforeEnd; i++) lines.push(` ${before[i]}`);
  return lines.join('\n');
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      return;
    } catch {}
  }
  try { child.kill('SIGKILL'); } catch {}
}

function rejectDangerousCommand(command) {
  const normalized = String(command).replace(/["']/g, '').toLowerCase();
  const dangerous = [
    [/(?:^|[;&|]\s*|sudo\s+)rm\b(?=[^;\n]*\s-(?:rf|fr)\b)(?=[^;\n]*(?:\\|\/|~|\$home|%userprofile%))/, '检测到递归强制删除根目录或用户目录'],
    [/\bremove-item\b(?=[^;\n]*-(?:recurse|r)\b)(?=[^;\n]*(?:[a-z]:\\(?:\s|$)|\\\\\?\\[a-z]:\\(?:\s|$)))/, '检测到递归删除驱动器根目录'],
    [/\b(?:del|erase)\b(?=[^;\n]*(?:\/s|-s)\b)(?=[^;\n]*(?:\/q|-q)\b)(?=[^;\n]*[a-z]:\\(?:\s|$))/, '检测到递归静默删除驱动器根目录'],
    [/\b(?:rd|rmdir)\b(?=[^;\n]*(?:\/s|-s)\b)(?=[^;\n]*(?:\/q|-q)\b)(?=[^;\n]*[a-z]:\\(?:\s|$))/, '检测到递归静默删除驱动器根目录'],
    [/(?:^|[;&|]\s*)format(?:\.com)?(?:\s|$)/, '检测到磁盘格式化命令'],
    [/(?:^|[;&|]\s*)diskpart(?:\.exe)?(?:\s|$)/, '检测到磁盘分区管理命令'],
    [/(?:^|[;&|]\s*)shutdown(?:\.exe)?(?:\s|$)/, '检测到系统关机/重启命令'],
    [/(?:^|[;&|]\s*)bcdedit(?:\.exe)?(?:\s|$)/, '检测到启动配置修改命令'],
    [/\breg(?:\.exe)?\s+delete\b/, '检测到注册表删除命令'],
  ];
  return dangerous.find(([pattern]) => pattern.test(normalized))?.[1] ?? '';
}

function globRegex(pattern) {
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let source = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') { i++; source += '(?:.*/)?'; }
        else source += '.*';
      } else source += '[^/]*';
    } else if (c === '?') source += '[^/]';
    else source += c.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

function matchesGlobs(path, patterns) {
  if (!patterns?.length) return true;
  const positive = patterns.filter(p => !p.startsWith('!'));
  const negative = patterns.filter(p => p.startsWith('!')).map(p => p.slice(1));
  const matches = p => globRegex(p).test(path) || (!p.includes('/') && globRegex(p).test(path.split('/').at(-1)));
  return (!positive.length || positive.some(matches)) && !negative.some(matches);
}

function decodeText(bytes, encoding) {
  let label = encoding;
  if (!label) {
    if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) label = 'utf-8';
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = 'utf-16le';
    else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = 'utf-16be';
    else label = 'utf-8';
  }
  return { text: new TextDecoder(label, { fatal: true }).decode(bytes), encoding: new TextDecoder(label).encoding };
}

function textResult(text) { return { content: [{ type: 'text', text }] }; }

async function execLocal(command, args, { cwd, timeoutMs = 120000, signal } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) return rejectPromise(new Error('调用已取消'));
    let executable = command;
    let spawnArgs = args;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
      const commandLine = [`"${executable}"`, ...args.map(part => `"${String(part).replaceAll('"', '""')}"`)].join(' ');
      executable = process.env.ComSpec || 'cmd.exe';
      spawnArgs = ['/d', '/s', '/c', `"${commandLine}"`];
    }
    const child = spawn(executable, spawnArgs, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(value);
    };
    const onAbort = () => { killProcessTree(child); finish(new Error('调用已取消')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { killProcessTree(child); finish(new Error(`命令执行超时（${timeoutMs} 毫秒）`)); }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { if (stdout.length < 262144) stdout += chunk; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { if (stderr.length < 131072) stderr += chunk; });
    child.on('error', err => finish(new Error(`命令启动失败：${err.message}`)));
    child.on('exit', (code, sig) => finish(null, { exitCode: code ?? -1, signal: sig || null, stdout, stderr }));
  });
}

export class BuiltinWorkspaceServer {
  constructor({ roots = [], allowRunCommand = true, commandLogDir = '', astGrepPath = '', aiCliPaths = {} } = {}) {
    this.roots = [];
    this.allowRunCommand = allowRunCommand !== false;
    this.commandLogDir = commandLogDir || process.env.GEMBRIDGE_COMMAND_LOG_DIR || join(process.env.USERPROFILE || homedir(), '.gemini', 'config', 'gembridge', 'command-logs');
    this.commandJobs = new Map();
    this.astGrepPath = astGrepPath || process.env.GEMBRIDGE_AST_GREP_PATH || '';
    this.aiCliPaths = aiCliPaths;
    this.delegateJobs = new Map();
    this.setRoots(roots);
  }

  async close() {
    const running = [...this.commandJobs.values(), ...this.delegateJobs.values()].filter(job => job.status === 'running');
    for (const job of running) killProcessTree(job.child);
    await Promise.all(running.map(job => new Promise(resolvePromise => {
      if (job.status !== 'running') return resolvePromise();
      const timer = setTimeout(resolvePromise, 1500);
      job.exitPromise?.finally(() => { clearTimeout(timer); resolvePromise(); });
    })));
  }

  async dispose() { return this.close(); }

  setRoots(roots = []) {
    const unique = [];
    const seen = new Set();
    for (const raw of roots || []) {
      const local = uriToLocalPath(raw);
      if (!local) continue;
      const key = normalizePathKey(local);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(local);
    }
    this.roots = unique;
  }

  getRoots() {
    return [...this.roots];
  }

  setAllowRunCommand(allow) {
    this.allowRunCommand = allow !== false;
  }

  listTools() {
    return BUILTIN_TOOLS.filter(t => this.allowRunCommand || (!RUN_COMMAND_TOOL_NAMES.has(t.name) && !GB_DELEGATE_TOOL_NAMES.has(t.name)));
  }

  async resolveAllowedPath(inputPath, { mustExist = true } = {}) {
    if (!this.roots.length) {
      throw new Error('未配置可用的工作区根目录，请先在 Gemini Browser 侧栏设置工作区路径或打开项目会话');
    }
    const raw = typeof inputPath === 'string' ? inputPath.trim() : '';
    const candidate = !raw ? this.roots[0] : (isAbsolute(raw) ? resolve(raw) : resolve(this.roots[0], raw));
    const realRoots = [];
    for (const root of this.roots) {
      try { realRoots.push(await realpath(root)); } catch { realRoots.push(resolve(root)); }
    }
    let resolvedTarget;
    if (mustExist) {
      try { resolvedTarget = await realpath(candidate); }
      catch { throw new Error(`路径不存在：${inputPath || '.'}`); }
    } else {
      // 对待新建文件，向上查找最近的已存在父目录并校验其规范真实路径
      let probe = candidate;
      const tail = [];
      while (true) {
        try {
          const realBase = await realpath(probe);
          resolvedTarget = tail.length ? join(realBase, ...tail.reverse()) : realBase;
          break;
        } catch {
          const parent = dirname(probe);
          if (parent === probe) throw new Error(`无法解析目标路径：${inputPath}`);
          tail.push(relative(parent, probe));
          probe = parent;
        }
      }
    }
    const matchedRoot = realRoots.find(r => isInsideRoot(resolvedTarget, r));
    if (!matchedRoot) {
      throw new Error(`路径超出授权工作区边界：${inputPath}`);
    }
    return { fullPath: resolvedTarget, root: matchedRoot, relPath: relative(matchedRoot, resolvedTarget) || '.' };
  }

  async callTool(name, args = {}, options = {}) {
    const safeArgs = args && typeof args === 'object' ? args : {};
    if (name === 'list_files') return this._listFiles(safeArgs);
    if (NATIVE_FILE_TOOL_NAMES.has(name)) return this._nativeFileTool(name, safeArgs, options);
    if (name === 'git_status') return this._gitStatus(safeArgs, options);
    if (name === 'git_diff') return this._gitDiff(safeArgs, options);
    if (name === 'git_log') return this._gitLog(safeArgs, options);
    if (name === 'edit_file') return this._editFile(safeArgs);
    if (name === 'write_file') return this._writeFile(safeArgs);
    if (name === 'move_file') return this._moveFile(safeArgs);
    if (name === 'delete_file') return this._deleteFile(safeArgs);
    if (name === 'run_command') return this._runCommand(safeArgs, options);
    if ((RUN_COMMAND_TOOL_NAMES.has(name) || GB_DELEGATE_TOOL_NAMES.has(name)) && !this.allowRunCommand) throw new Error('当前配置已禁止内置工作区受控命令工具');
    if (name === 'command_output') return this._commandOutput(safeArgs);
    if (name === 'command_input') return this._commandInput(safeArgs);
    if (name === 'command_kill') return this._commandKill(safeArgs);
    if (name === 'gb_delegate') return this._gbDelegate(safeArgs, options);
    if (name === 'ast_grep') return this._astGrep(safeArgs, options);
    throw new Error(`未知内置工具：${name}`);
  }

  async _scanFiles(base, useIgnore = true) {
    if (!(await stat(base)).isDirectory()) return [base];
    const result = [];
    const walk = async (dir, inherited) => {
      const rules = [...inherited];
      if (useIgnore) for (const file of ['.gitignore', '.ignore']) {
        const text = await readFile(join(dir, file), 'utf8').catch(() => '');
        for (let line of text.split(/\r?\n/)) {
          line = line.trim();
          if (!line || line.startsWith('#')) continue;
          const negate = line.startsWith('!');
          if (negate) line = line.slice(1);
          const directory = line.endsWith('/');
          line = line.replace(/^\/|\/$/g, '');
          if (line) rules.push({ base: dir, pattern: line, negate, directory });
        }
      }
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (!entry.isDirectory() && !entry.isFile()) continue;
        if (useIgnore && entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
        const path = join(dir, entry.name);
        let ignored = false;
        for (const rule of rules) {
          const rel = relative(rule.base, path).replace(/\\/g, '/');
          if ((!rule.directory || entry.isDirectory()) && matchesGlobs(rel, [rule.pattern])) ignored = !rule.negate;
        }
        if (ignored) continue;
        if (entry.isDirectory()) await walk(path, rules);
        else result.push(path);
      }
    };
    await walk(base, []);
    return result;
  }

  async _nativeFileTool(name, args, options = {}) {
    if (options.signal?.aborted) throw new Error('调用已取消');
    if (name === 'inspect_local_file') {
      const hasFile = Object.hasOwn(args, 'file_path'), hasFiles = Object.hasOwn(args, 'files');
      if (hasFile === hasFiles) throw new Error('inspect_local_file 必须且只能提供 file_path 或 files');
      if (hasFiles && (!Array.isArray(args.files) || !args.files.length || args.files.length > 32)) throw new Error('files 必须包含 1~32 项');
      const entries = hasFiles ? args.files : [{ path: args.file_path, offset: args.offset, limit: args.limit, encoding: args.encoding }];
      const resolved = [];
      for (const entry of entries) {
        if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) throw new Error('必须提供文件路径');
        resolved.push({ ...entry, path: (await this.resolveAllowedPath(entry.path, { mustExist: true })).fullPath });
      }
      const output = [];
      let partial = false;
      for (const entry of resolved) {
        const bytes = await readFile(entry.path);
        const extension = extname(entry.path).toLowerCase();
        if (!hasFiles && args.view === 'hex') {
          const offset = Math.max(0, (Number(entry.offset) || 1) - 1);
          const end = Math.min(bytes.length, offset + Math.max(1, Number(entry.limit) || 256));
          for (let i = offset; i < end; i += 16) {
            const chunk = bytes.subarray(i, Math.min(i + 16, end));
            output.push(`${i.toString(16).padStart(8, '0')}  ${[...chunk].map(b => b.toString(16).padStart(2, '0')).join(' ').padEnd(47)}  ${[...chunk].map(b => b >= 32 && b < 127 ? String.fromCharCode(b) : '.').join('')}`);
          }
          partial = end < bytes.length;
          break;
        }
        const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml' }[extension];
        if (!hasFiles && mime) {
          if (bytes.length > 10 * 1024 * 1024) throw new Error('图片超过 10 MiB 限制');
          return { content: [{ type: 'text', text: `${entry.path}\nComplete` }, { type: 'image', data: bytes.toString('base64'), mimeType: mime }] };
        }
        if (!hasFiles && extension === '.pdf') return textResult('PDF 文本或页面渲染未内置；可使用 view="hex" 查看原始字节。\nComplete');
        const { text } = decodeText(bytes, entry.encoding);
        const lines = text.split(/\r?\n/);
        const start = Math.max(0, (Number(entry.offset) || 1) - 1);
        const end = Math.min(lines.length, start + Math.max(1, Number(entry.limit ?? args.limit) || 2000));
        if (hasFiles) output.push(`=== ${entry.path} ===`);
        for (let i = start; i < end; i++) output.push(`${i + 1}\t${lines[i]}`);
        partial ||= end < lines.length;
      }
      output.push(partial ? 'Partial' : 'Complete');
      return textResult(output.join('\n'));
    }
    if (name === 'replace' && (typeof args.path !== 'string' || !args.path.trim())) throw new Error('replace 必须提供 path');
    const { fullPath } = await this.resolveAllowedPath(args.path ?? '', { mustExist: true });
    const directory = (await stat(fullPath)).isDirectory();
    if (name === 'glob' && (!Array.isArray(args.pattern) || !args.pattern.every(p => typeof p === 'string'))) throw new Error('glob pattern 必须是字符串数组');
    if (name !== 'glob' && typeof args.pattern !== 'string') throw new Error(`${name} 必须提供 pattern`);
    let files = await this._scanFiles(fullPath, name !== 'glob' || args.filter_mode !== 'all');
    const rel = file => (directory ? relative(fullPath, file) : file.split(/[\\/]/).at(-1)).replace(/\\/g, '/');
    files = files.filter(file => matchesGlobs(rel(file), name === 'glob' ? args.pattern : args.glob));
    if (name === 'glob') {
      const entries = await Promise.all(files.map(async path => ({ path, info: await stat(path) })));
      entries.sort(args.sort === 'modified' ? (a, b) => b.info.mtimeMs - a.info.mtimeMs || a.path.localeCompare(b.path) : (a, b) => a.path.localeCompare(b.path));
      const offset = Math.max(0, Number(args.offset) || 0), limit = Math.min(1000, Math.max(1, Number(args.limit) || 100));
      const page = entries.slice(offset, offset + limit).map(({ path, info }) => args.output_mode === 'details' ? JSON.stringify({ path, bytes: info.size, modified: info.mtime.toISOString() }) : path);
      page.push(offset + limit < entries.length ? `Partial (next offset: ${offset + limit})` : 'Complete');
      return textResult(page.join('\n'));
    }
    const typeMap = { js: ['.js', '.mjs', '.cjs', '.jsx'], ts: ['.ts', '.tsx'], py: ['.py'], rs: ['.rs'], rust: ['.rs'], go: ['.go'], java: ['.java'], json: ['.json'], md: ['.md'], css: ['.css'], html: ['.html', '.htm'] };
    if (name === 'grep' && args.type) files = files.filter(file => (typeMap[args.type] || []).includes(extname(file).toLowerCase()));
    let pattern = args.pattern;
    if (name === 'replace' && args.literal) pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(pattern, `g${args.case_insensitive ? 'i' : ''}${(args.multiline || args.dot_all) ? 's' : ''}`);
    const rows = [], changes = [];
    let total = 0, matchedFiles = 0;
    for (const path of files) {
      if (options.signal?.aborted) throw new Error('调用已取消');
      const bytes = await readFile(path);
      let decoded;
      try {
        decoded = decodeText(bytes, directory ? undefined : args.encoding);
      } catch (error) {
        if (directory && args.fallback_encoding) {
          try { decoded = decodeText(bytes, args.fallback_encoding); } catch { continue; }
        } else if (directory) continue;
        else throw error;
      }
      if (decoded.text.includes('\0')) continue;
      if (name === 'replace') {
        if (typeof args.replacement !== 'string') throw new Error('replace 必须提供 replacement');
        let count = 0;
        const replacement = args.replacement.replace(/\$\{([A-Za-z_]\w*)\}/g, '$<$1>');
        const next = decoded.text.replace(regex, (...parts) => {
          count++;
          const match = parts[0], groups = typeof parts.at(-1) === 'object' ? parts.at(-1) : undefined;
          const captures = parts.slice(1, groups ? -3 : -2);
          return replacement.replace(/\$\$|\$<([^>]+)>|\$(\d+)/g, (token, key, number) => token === '$$' ? '$' : key ? (groups?.[key] ?? '') : (captures[Number(number) - 1] ?? token));
        });
        if (!count) continue;
        total += count; matchedFiles++;
        if (!['utf-8', 'utf-16le', 'utf-16be'].includes(decoded.encoding)) throw new Error(`不能安全写回 ${decoded.encoding} 编码文件：${path}`);
        let data;
        if (decoded.encoding === 'utf-8') data = Buffer.from(next, 'utf8');
        else { data = Buffer.from(next, 'utf16le'); if (decoded.encoding === 'utf-16be') data.swap16(); }
        const bom = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? bytes.subarray(0, 3) : (bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff) ? bytes.subarray(0, 2) : Buffer.alloc(0);
        changes.push({ path, bytes, data: Buffer.concat([bom, data]), count });
        rows.push(`${path}: ${count}`);
      } else {
        const matches = [...decoded.text.matchAll(regex)];
        if (!matches.length) continue;
        matchedFiles++; total += matches.length;
        if (args.output_mode === 'count') rows.push(`${path}:${matches.length}`);
        else if (args.output_mode === 'content') {
          const lines = decoded.text.split(/\r?\n/), selected = new Set();
          for (const match of matches) {
            const line = decoded.text.slice(0, match.index).split('\n').length - 1;
            if (args.only_matching) rows.push(`${path}:${args.line_numbers ? `${line + 1}:` : ''}${match[0]}`);
            else {
              const before = Number(args.context ?? args.before_context) || 0, after = Number(args.context ?? args.after_context) || 0;
              for (let i = Math.max(0, line - before); i <= Math.min(lines.length - 1, line + after); i++) selected.add(i);
            }
          }
          for (const i of [...selected].sort((a, b) => a - b)) rows.push(`${path}:${args.line_numbers ? `${i + 1}:` : ''}${lines[i]}`);
        } else if (args.output_mode !== 'summary') rows.push(path);
      }
    }
    if (name === 'replace') {
      if (args.max_replacements !== undefined && total > args.max_replacements) throw new Error(`替换数 ${total} 超过 max_replacements，未写入`);
      if (!args.dry_run) for (const change of changes) {
        if (!(await readFile(change.path)).equals(change.bytes)) throw new Error(`文件已被并发修改：${change.path}`);
      }
      if (!args.dry_run) for (const change of changes) {
        const temp = join(dirname(change.path), `.gembridge-${randomUUID()}.tmp`);
        try { await writeFile(temp, change.data, { flag: 'wx' }); await rename(temp, change.path); }
        finally { await rm(temp, { force: true }); }
      }
      return textResult([...rows, `文件数: ${matchedFiles}, 替换数: ${total}${args.dry_run ? ' (dry_run)' : ''}`, 'Complete'].join('\n'));
    }
    if (args.output_mode === 'summary') return textResult(`文件数: ${matchedFiles}, 匹配数: ${total}\nComplete`);
    const offset = Math.max(0, Number(args.offset) || 0), limit = Math.max(0, Number(args.head_limit) || 0);
    const page = rows.slice(offset, limit ? offset + limit : undefined);
    page.push(limit && offset + limit < rows.length ? `Partial (next offset: ${offset + limit})` : 'Complete');
    return textResult(page.join('\n'));
  }

  async _listFiles(args) {
    const { fullPath, root } = await this.resolveAllowedPath(args.path, { mustExist: true });
    const info = await stat(fullPath);
    if (!info.isDirectory()) throw new Error('指定路径不是目录');
    const maxDepth = Math.min(8, Math.max(1, Number(args.max_depth) || 3));
    const maxEntries = Math.min(1000, Math.max(1, Number(args.max_entries) || 200));
    const lines = [];
    let truncated = false;

    const walk = async (dir, depth) => {
      if (lines.length >= maxEntries) { truncated = true; return; }
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (lines.length >= maxEntries) { truncated = true; return; }
        if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
        const next = join(dir, entry.name);
        const rel = relative(root, next).replace(/\\/g, '/');
        lines.push(entry.isDirectory() ? `${rel}/` : rel);
        if (entry.isDirectory() && depth < maxDepth) await walk(next, depth + 1);
      }
    };
    await walk(fullPath, 1);
    const header = `工作区目录：${fullPath}（共 ${lines.length} 项${truncated ? '，已达上限' : ''}）`;
    return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] };
  }

  async _editFile(args) {
    if (!args.path) throw new Error('edit_file 必须提供 path');
    const items = Array.isArray(args.edits) && args.edits.length
      ? args.edits
      : [{ old_text: args.old_text, new_text: args.new_text, replace_all: args.replace_all }];
    if (items.length > 64) throw new Error('edit_file 单次最多支持 64 处批量替换');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object') throw new Error(`edits[${i}] 格式无效`);
      if (typeof item.old_text !== 'string' || !item.old_text) throw new Error(`edit_file 第 ${i + 1} 项必须提供非空 old_text`);
      if (typeof item.new_text !== 'string') throw new Error(`edit_file 第 ${i + 1} 项必须提供字符串 new_text`);
    }
    const { fullPath, relPath } = await this.resolveAllowedPath(args.path, { mustExist: true });
    const before = await readFile(fullPath, 'utf8');
    const currentRev = computeRevision(before);
    if (args.expected_revision && String(args.expected_revision).trim() !== currentRev) {
      throw new Error(`文件修订号不匹配（期望 ${args.expected_revision}，当前 ${currentRev}），请重新检查文件后重试`);
    }
    let after = before;
    let totalReplaced = 0;
    for (let i = 0; i < items.length; i++) {
      const { old_text: oldText, new_text: newText, replace_all: replaceAll } = items[i];
      const occurrences = after.split(oldText).length - 1;
      const prefix = items.length > 1 ? `第 ${i + 1} 项 ` : '';
      if (occurrences === 0) throw new Error(`${prefix}未在文件中找到完全匹配的 old_text，请核对缩进和换行后重试`);
      if (occurrences > 1 && replaceAll !== true) {
        throw new Error(`${prefix}old_text 在文件中匹配了 ${occurrences} 次，请补充更多上下文使其唯一，或设置 replace_all=true`);
      }
      after = replaceAll === true ? after.replaceAll(oldText, newText) : after.replace(oldText, newText);
      totalReplaced += replaceAll === true ? occurrences : 1;
    }
    await writeFile(fullPath, after, 'utf8');
    const nextRev = computeRevision(after);
    const diff = buildCompactDiff(relPath.replace(/\\/g, '/'), before, after);
    return { content: [{ type: 'text', text: `已修改 ${relPath.replace(/\\/g, '/')}（替换 ${totalReplaced} 处，新 revision: ${nextRev}）\n${diff}` }] };
  }

  async _moveFile(args) {
    if (!args.from_path) throw new Error('move_file 必须提供 from_path');
    if (!args.to_path) throw new Error('move_file 必须提供 to_path');
    const src = await this.resolveAllowedPath(args.from_path, { mustExist: true });
    if (normalizePathKey(src.fullPath) === normalizePathKey(src.root)) {
      throw new Error('禁止移动工作区根目录本身');
    }
    const dst = await this.resolveAllowedPath(args.to_path, { mustExist: false });
    if (normalizePathKey(src.fullPath) === normalizePathKey(dst.fullPath)) {
      throw new Error('源路径与目标路径相同，无需移动');
    }
    if (args.overwrite !== true) {
      const exists = await stat(dst.fullPath).then(() => true).catch(() => false);
      if (exists) throw new Error(`目标路径已存在：${dst.relPath.replace(/\\/g, '/')}（如需覆盖请设置 overwrite=true）`);
    }
    await mkdir(dirname(dst.fullPath), { recursive: true });
    await rename(src.fullPath, dst.fullPath);
    return { content: [{ type: 'text', text: `已移动 ${src.relPath.replace(/\\/g, '/')} -> ${dst.relPath.replace(/\\/g, '/')}` }] };
  }

  async _deleteFile(args) {
    if (!args.path) throw new Error('delete_file 必须提供 path');
    const target = await this.resolveAllowedPath(args.path, { mustExist: true });
    if (normalizePathKey(target.fullPath) === normalizePathKey(target.root)) {
      throw new Error('禁止删除工作区根目录本身');
    }
    const st = await stat(target.fullPath);
    if (st.isDirectory() && args.recursive !== true) {
      throw new Error(`目标为目录：${target.relPath.replace(/\\/g, '/')}（如需递归删除请显式设置 recursive=true）`);
    }
    await rm(target.fullPath, { recursive: st.isDirectory(), force: false });
    return { content: [{ type: 'text', text: `已删除${st.isDirectory() ? '目录' : '文件'} ${target.relPath.replace(/\\/g, '/')}` }] };
  }

  async _writeFile(args) {
    if (!args.path) throw new Error('write_file 必须提供 path');
    if (typeof args.content !== 'string') throw new Error('write_file 必须提供字符串 content');
    const { fullPath, relPath } = await this.resolveAllowedPath(args.path, { mustExist: false });
    let existed = false;
    try {
      const prev = await readFile(fullPath, 'utf8');
      existed = true;
      const currentRev = computeRevision(prev);
      if (args.expected_revision && String(args.expected_revision).trim() !== currentRev) {
        throw new Error(`文件修订号不匹配（期望 ${args.expected_revision}，当前 ${currentRev}），请重新检查文件后重试`);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, args.content, 'utf8');
    const nextRev = computeRevision(args.content);
    const bytes = Buffer.byteLength(args.content, 'utf8');
    return { content: [{ type: 'text', text: `已${existed ? '覆盖写入' : '创建'} ${relPath.replace(/\\/g, '/')}（${bytes} 字节，revision: ${nextRev}）` }] };
  }

  async _gitStatus(args, options) {
    const { fullPath } = await this.resolveAllowedPath(args.cwd, { mustExist: true });
    const res = await execLocal('git', ['status', '--short', '--branch'], { cwd: fullPath, timeoutMs: options.timeoutMs || 30000, signal: options.signal });
    const text = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') || '工作区干净';
    return { isError: res.exitCode !== 0, content: [{ type: 'text', text }] };
  }

  async _gitDiff(args, options) {
    const { fullPath } = await this.resolveAllowedPath(args.cwd, { mustExist: true });
    const gitArgs = ['diff'];
    if (args.staged === true) gitArgs.push('--staged');
    if (args.path) {
      const target = await this.resolveAllowedPath(args.path, { mustExist: false });
      gitArgs.push('--', relative(fullPath, target.fullPath) || '.');
    }
    const res = await execLocal('git', gitArgs, { cwd: fullPath, timeoutMs: options.timeoutMs || 30000, signal: options.signal });
    const text = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') || '无 Diff 变更';
    return { isError: res.exitCode !== 0, content: [{ type: 'text', text }] };
  }

  async _gitLog(args, options) {
    const { fullPath } = await this.resolveAllowedPath(args.cwd, { mustExist: true });
    const limit = Math.min(100, Math.max(1, Number(args.limit) || 15));
    const gitArgs = ['log', '-n', String(limit), '--date=short', '--pretty=format:%h %ad %an | %s'];
    if (args.stat === true) gitArgs.push('--stat');
    if (args.path) {
      const target = await this.resolveAllowedPath(args.path, { mustExist: false });
      gitArgs.push('--', relative(fullPath, target.fullPath) || '.');
    }
    const res = await execLocal('git', gitArgs, { cwd: fullPath, timeoutMs: options.timeoutMs || 30000, signal: options.signal });
    const text = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n') || '暂无提交记录';
    return { isError: res.exitCode !== 0, content: [{ type: 'text', text }] };
  }

  async _pruneCommandLogs() {
    await mkdir(this.commandLogDir, { recursive: true });
    const entries = await readdir(this.commandLogDir, { withFileTypes: true });
    const files = await Promise.all(entries.filter(entry => entry.isFile() && /^job-[\w-]+\.log$/.test(entry.name)).map(async entry => {
      const path = join(this.commandLogDir, entry.name);
      const info = await stat(path).catch(() => null);
      return info ? { path, mtimeMs: info.mtimeMs } : null;
    }));
    const ordered = files.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of ordered.slice(50)) {
      if (![...this.commandJobs.values()].some(job => job.logPath === stale.path && job.status === 'running')) await rm(stale.path, { force: true });
    }
    const completed = [...this.commandJobs.values()].filter(job => job.status !== 'running').sort((a, b) => b.startedAt - a.startedAt);
    for (const stale of completed.slice(50)) this.commandJobs.delete(stale.id);
  }

  _jobSummary(job) {
    return { job_id: job.id, status: job.status, exit_code: job.exitCode, duration_ms: Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt), cwd: job.cwd, log_path: job.logPath };
  }

  async _runCommand(args, options) {
    if (!this.allowRunCommand) throw new Error('当前配置已禁止内置工作区受控命令工具（run_command）');
    const command = String(args.command ?? '').trim();
    if (!command) throw new Error('run_command 必须提供 command');
    const danger = rejectDangerousCommand(command);
    if (danger) throw new Error(`run_command 已拦截：${danger}。如确需执行，请在受控终端中自行操作。`);
    const { fullPath } = await this.resolveAllowedPath(args.cwd, { mustExist: true });
    await this._pruneCommandLogs();
    const id = randomUUID();
    const logPath = join(this.commandLogDir, `job-${id}.log`);
    await writeFile(logPath, `job_id: ${id}\ncwd: ${fullPath}\ncommand: ${command}\n\n`, 'utf8');
    const log = createWriteStream(logPath, { flags: 'a' });
    const shell = process.platform === 'win32'
      ? { bin: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-Command', command] }
      : { bin: '/bin/sh', args: ['-lc', command] };
    const child = spawn(shell.bin, shell.args, { cwd: fullPath, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const job = { id, child, cwd: fullPath, logPath, log, status: 'running', exitCode: null, startedAt: Date.now(), endedAt: null, stdinClosed: false };
    this.commandJobs.set(id, job);
    const writeChunk = (label, chunk) => log.write(`[${label}] ${chunk}`);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => writeChunk('stdout', chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => writeChunk('stderr', chunk));
    job.exitPromise = new Promise(resolvePromise => { job.resolveExit = resolvePromise; });
    child.on('error', error => {
      writeChunk('error', `命令启动失败：${error.message}\n`);
      job.status = 'exited'; job.exitCode = -1; job.endedAt = Date.now();
      log.end(() => { job.resolveExit(); void this._pruneCommandLogs().catch(() => {}); });
    });
    child.on('exit', (code, signal) => {
      if (job.status === 'running') job.status = job.status === 'killed' ? 'killed' : 'exited';
      job.exitCode = code ?? (signal ? -1 : 0); job.endedAt = Date.now();
      log.end(() => { job.resolveExit(); void this._pruneCommandLogs().catch(() => {}); });
    });
    if (typeof args.stdin === 'string' && args.stdin) child.stdin.write(args.stdin);
    if (args.background !== true) {
      child.stdin.end();
      job.stdinClosed = true;
      const timeoutMs = Math.min(600000, Math.max(1000, Number(args.timeout_ms) || options.timeoutMs || 180000));
      let reason = '';
      let timer;
      const timeout = new Promise(resolvePromise => {
        timer = setTimeout(() => { reason = `命令执行超时（${timeoutMs} 毫秒）`; job.status = 'killed'; killProcessTree(child); resolvePromise(); }, timeoutMs);
        timer.unref?.();
      });
      const abort = () => { reason = '调用已取消'; job.status = 'killed'; killProcessTree(child); };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      await Promise.race([job.exitPromise, timeout]);
      if (job.status === 'running') await job.exitPromise;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (reason) job.error = reason;
      if (!job.stdinClosed) { child.stdin.end(); job.stdinClosed = true; }
      if (reason) throw new Error(reason);
    }
    await this._pruneCommandLogs();
    if (args.background === true && job.status === 'running') return { content: [{ type: 'text', text: JSON.stringify({ ...this._jobSummary(job), message: '作业已在后台启动；使用 command_output 查询状态和日志。' }) }] };
    const fullLog = await readFile(logPath, 'utf8');
    const outputLimit = 12000;
    const summary = fullLog.length > outputLimit
      ? `${fullLog.slice(0, 8000)}\n\n...[日志摘要已省略 ${fullLog.length - outputLimit} 字符；请用 command_output 分页读取完整日志]...\n\n${fullLog.slice(-4000)}`
      : fullLog;
    const result = { ...this._jobSummary(job), message: job.error ?? '', output_summary: summary };
    return { isError: job.exitCode !== 0 || Boolean(job.error), content: [{ type: 'text', text: JSON.stringify(result) }] };
  }

  async _commandOutput(args) {
    const waitMs = Math.min(60000, Math.max(0, Number(args.wait_ms ?? 5000) || 0));
    if (!args.job_id) {
      const jobs = [...this.commandJobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 50);
      return { content: [{ type: 'text', text: JSON.stringify(jobs.map(job => this._jobSummary(job))) }] };
    }
    const job = this.commandJobs.get(String(args.job_id));
    if (!job) throw new Error(`未找到受控命令作业：${args.job_id}`);
    if (job.status === 'running' && waitMs > 0) await new Promise(resolvePromise => {
      const timer = setTimeout(resolvePromise, waitMs);
      job.exitPromise.then(() => { clearTimeout(timer); resolvePromise(); });
    });
    const bytes = await readFile(job.logPath);
    let offset = Math.min(bytes.length, Math.max(0, Number(args.offset) || 0));
    let output;
    if (args.offset !== undefined) {
      output = bytes.subarray(offset).toString('utf8');
    } else {
      const text = bytes.toString('utf8');
      const lines = text.split(/\r?\n/);
      const count = Math.min(2000, Math.max(1, Number(args.tail_lines) || 100));
      output = lines.slice(-count).join('\n');
      offset = Buffer.byteLength(text.slice(0, Math.max(0, text.length - output.length)), 'utf8');
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ...this._jobSummary(job), output, next_offset: bytes.length }) }] };
  }

  _commandInput(args) {
    const job = this.commandJobs.get(String(args.job_id ?? ''));
    if (!job) throw new Error(`未找到受控命令作业：${args.job_id}`);
    if (job.status !== 'running' || job.stdinClosed || job.child.stdin.destroyed) throw new Error('该作业未运行或 stdin 已关闭');
    const input = String(args.input ?? '') + (args.append_newline === false ? '' : '\n');
    job.child.stdin.write(input);
    if (args.close_stdin === true) { job.child.stdin.end(); job.stdinClosed = true; }
    return { content: [{ type: 'text', text: `已向作业 ${job.id} 写入 ${Buffer.byteLength(input)} 字节${job.stdinClosed ? '并关闭 stdin' : ''}` }] };
  }

  async _commandKill(args) {
    const job = this.commandJobs.get(String(args.job_id ?? ''));
    if (!job) throw new Error(`未找到受控命令作业：${args.job_id}`);
    if (job.status !== 'running') return { content: [{ type: 'text', text: `作业已结束：${job.status}` }] };
    job.status = 'killed';
    killProcessTree(job.child);
    await Promise.race([job.exitPromise, new Promise(resolvePromise => setTimeout(resolvePromise, 1500))]);
    return { content: [{ type: 'text', text: JSON.stringify(this._jobSummary(job)) }] };
  }

  async _resolveAiCli(target) {
    const override = this.aiCliPaths[target] || process.env[`GEMBRIDGE_AI_CLI_${target.toUpperCase()}`];
    if (override) {
      try { await access(override); return override; } catch { return ''; }
    }
    const names = process.platform === 'win32' ? [`${target}.exe`, `${target}.cmd`, `${target}.bat`, target] : [target];
    const candidates = [];
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
      candidates.push(join(local, target, 'bin', `${target}.exe`));
      if (target === 'codex') candidates.push(join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'));
    }
    for (const dir of (process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean)) {
      for (const name of names) candidates.push(join(dir.replace(/^"|"$/g, ''), name));
    }
    for (const candidate of candidates) {
      try { await access(candidate); return candidate; } catch {}
    }
    return '';
  }

  async _gbDelegate(args, options = {}) {
    const action = args.action ?? 'send';
    if (!GB_DELEGATE_ACTIONS.has(action)) throw new Error('gb_delegate action 无效');
    const jobs = [...this.delegateJobs.values()].sort ( (a, b) => b.startedAt - a.startedAt);
    const previous = args.job_id ? this.delegateJobs.get(String(args.job_id)) : jobs.find(job => !args.target || job.target === args.target);
    if (args.job_id && !previous) throw new Error(`未找到委派作业：${args.job_id}`);
    if (action === 'status' && !args.job_id) {
      const availability = Object.fromEntries(await Promise.all([...GB_DELEGATE_TARGETS].map(async target => [target, Boolean(await this._resolveAiCli(target))])));
      return textResult(JSON.stringify({ jobs: jobs.slice(0, 50).map(job => ({ ...this._jobSummary(job), target: job.target })), availability }));
    }
    if (['status', 'observe', 'result', 'cancel'].includes(action)) {
      if (!previous) throw new Error('未找到委派作业');
      if (action === 'cancel' && previous.status === 'running') {
        previous.status = 'killed';
        killProcessTree(previous.child);
        await Promise.race([previous.exitPromise, new Promise(resolvePromise => setTimeout(resolvePromise, 1500))]);
      }
      const output = action === 'observe' || action === 'result' ? (await readFile(previous.logPath, 'utf8')).slice(action === 'observe' ? -4000 : -262144) : undefined;
      return textResult(JSON.stringify({ ...this._jobSummary(previous), target: previous.target, ...(output !== undefined ? { output } : {}) }));
    }
    const target = args.target || (action === 'continue' ? previous?.target : '');
    if (!GB_DELEGATE_TARGETS.has(target)) throw new Error('gb_delegate 必须提供有效 target（agy、codex、claude、dsh、grok）');
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('gb_delegate 必须提供非空 prompt');
    if (args.model !== undefined && (typeof args.model !== 'string' || !args.model.trim() || /[\r\n]/.test(args.model))) throw new Error('gb_delegate model 无效');
    if (args.effort !== undefined && !['low', 'medium', 'high', 'xhigh', 'max'].includes(args.effort)) throw new Error('gb_delegate effort 无效');
    if (args.readonly !== undefined && typeof args.readonly !== 'boolean') throw new Error('gb_delegate readonly 必须是布尔值');
    if (args.wait !== undefined && typeof args.wait !== 'boolean') throw new Error('gb_delegate wait 必须是布尔值');
    if (args.timeout_ms !== undefined && (!Number.isInteger(args.timeout_ms) || args.timeout_ms < 5000 || args.timeout_ms > 3600000)) throw new Error('gb_delegate timeout_ms 必须是 5000~3600000 的整数');
    const { fullPath } = await this.resolveAllowedPath(args.cwd ?? previous?.cwd ?? '', { mustExist: true });
    const executable = await this._resolveAiCli(target);
    if (!executable) throw new Error(`当前电脑未检测到 ${target} CLI；其他已安装目标与内置工具不受影响。`);
    const cliArgs = [];
    if (target === 'agy') {
      cliArgs.push('--print', '--mode', args.readonly === false ? 'auto' : 'plan');
      if (action === 'continue') cliArgs.push('--continue');
      if (args.model) cliArgs.push('--model', args.model);
      if (args.effort) cliArgs.push('--effort', args.effort);
    } else if (target === 'codex') {
      cliArgs.push('exec');
      if (action === 'continue') {
        cliArgs.push('resume', '--last', '--skip-git-repo-check');
      } else {
        cliArgs.push('--skip-git-repo-check', '--sandbox', args.readonly === false ? 'workspace-write' : 'read-only');
      }
      if (args.model) cliArgs.push('-m', args.model);
      if (args.effort) cliArgs.push('-c', `model_reasoning_effort="${args.effort}"`);
      cliArgs.push('-');
    } else if (target === 'claude') {
      cliArgs.push('-p', '--permission-mode', args.readonly === false ? 'acceptEdits' : 'plan');
      if (action === 'continue') cliArgs.push('--continue');
      if (args.model) cliArgs.push('--model', args.model);
      if (args.effort) cliArgs.push('--effort', args.effort);
    }
    if (options.signal?.aborted) throw new Error('调用已取消');
    await mkdir(this.commandLogDir, { recursive: true });
    const id = `gb-${target}-${randomUUID()}`, logPath = join(this.commandLogDir, `${id}.log`);
    await writeFile(logPath, '', { flag: 'wx' });
    const log = createWriteStream(logPath, { flags: 'a' });
    let command = executable, spawnArgs = cliArgs;
    if (/\.(mjs|js)$/i.test(command)) { spawnArgs = [command, ...spawnArgs]; command = process.execPath; }
    else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
      const quoted = [command, ...spawnArgs].map(part => `"${String(part).replaceAll('"', '""')}"`).join(' ');
      command = process.env.ComSpec || 'cmd.exe'; spawnArgs = ['/d', '/s', '/c', `"${quoted}"`];
    }
    const child = spawn(command, spawnArgs, { cwd: fullPath, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const job = { id, target, child, cwd: fullPath, logPath, status: 'running', exitCode: null, startedAt: Date.now(), endedAt: null };
    this.delegateJobs.set(id, job);
    job.exitPromise = new Promise(resolvePromise => { job.resolveExit = resolvePromise; });
    child.stdout.on('data', chunk => log.write(chunk));
    child.stderr.on('data', chunk => log.write(chunk));
    child.stdin.on('error', () => {});
    let finished = false;
    const finish = (code, error) => {
      if (finished) return;
      finished = true;
      if (error) log.write(`启动失败：${error.message}\n`);
      if (job.status === 'running') job.status = 'exited';
      job.exitCode = code ?? -1; job.endedAt = Date.now();
      clearTimeout(job.timer);
      log.end(() => job.resolveExit());
    };
    child.on('error', error => finish(-1, error));
    child.on('close', code => finish(code));
    child.stdin.end(args.prompt);
    const timeoutMs = args.timeout_ms || options.timeoutMs || 600000;
    job.timer = setTimeout(() => { if (job.status === 'running') { job.status = 'timeout'; killProcessTree(child); } }, timeoutMs);
    job.timer.unref?.();
    if (args.wait !== false) {
      const abort = () => { job.status = 'killed'; killProcessTree(child); };
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      await job.exitPromise;
      options.signal?.removeEventListener('abort', abort);
      if (options.signal?.aborted) throw new Error('调用已取消');
      const output = (await readFile(logPath, 'utf8')).slice(-262144);
      return { isError: job.exitCode !== 0 || job.status !== 'exited', content: [{ type: 'text', text: JSON.stringify({ ...this._jobSummary(job), target, output }) }] };
    }
    return textResult(JSON.stringify({ ...this._jobSummary(job), target }));
  }

  async _resolveAstGrepPath() {
    if (this.astGrepPath) {
      try { await access(this.astGrepPath); return this.astGrepPath; } catch { return ''; }
    }
    const binary = process.platform === 'win32' ? 'ast-grep.exe' : 'ast-grep';
    const candidates = [resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', binary), join(process.env.USERPROFILE || homedir(), '.gemini', 'config', 'gembridge', 'bin', binary)];
    const wrappers = [];
    const dirs = (process.env.PATH || process.env.Path || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean).map(dir => dir.replace(/^"|"$/g, ''));
    const names = process.platform === 'win32' ? ['ast-grep.exe', 'sg.exe'] : ['ast-grep', 'sg'];
    for (const dir of dirs) {
      for (const name of names) candidates.push(join(dir, name));
      if (process.platform === 'win32') wrappers.push(join(dir, 'ast-grep.cmd'), join(dir, 'sg.cmd'));
    }
    if (process.platform === 'win32') {
      for (const prefix of [process.env.npm_config_prefix, process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '', process.env.NVM_HOME ? join(process.env.NVM_HOME, 'node_global') : ''].filter(Boolean)) {
      }
    }
    for (const candidate of [...candidates, ...wrappers]) {
      try { await access(candidate); return candidate; } catch {}
    }
    return '';
  }

  async _astGrep(args, options) {
    if (typeof args.pattern !== 'string' || !args.pattern.trim()) throw new Error('ast_grep 必须提供非空 pattern');
    const { fullPath } = await this.resolveAllowedPath(args.path ?? this.roots[0] ?? '', { mustExist: true });
    const runCwd = (await stat(fullPath)).isDirectory() ? fullPath : dirname(fullPath);
    const executable = await this._resolveAstGrepPath();
    if (!executable) throw new Error('未找到 ast-grep 内置程序，请检查安装文件或设置 GEMBRIDGE_AST_GREP_PATH');
    const base = ['run', '--pattern', args.pattern];
    if (args.lang) base.push('--lang', String(args.lang));
    for (const glob of Array.isArray(args.globs) ? args.globs : []) base.push('--globs', String(glob));
    if (args.context !== undefined) base.push('--context', String(Math.min(20, Math.max(0, Number(args.context) || 0))));
    const maxResults = Math.min(500, Math.max(1, Number(args.max_results) || 80));
    if (args.rewrite !== undefined) {
      if (typeof args.rewrite !== 'string') throw new Error('ast_grep 的 rewrite 必须是字符串');
      if (args.apply === true) {
        const result = await execLocal(executable, [...base, '--rewrite', args.rewrite, '--update-all', fullPath], { cwd: runCwd, timeoutMs: options.timeoutMs || 120000, signal: options.signal });
        return { isError: result.exitCode !== 0, content: [{ type: 'text', text: `ast-grep 改写${result.exitCode === 0 ? '完成' : '失败'}（退出码 ${result.exitCode}）\n${[result.stdout, result.stderr].filter(Boolean).join('\n')}` }] };
      }
      base.push('--rewrite', args.rewrite);
    }
    base.push('--json=stream', fullPath);
    const result = await execLocal(executable, base, { cwd: runCwd, timeoutMs: options.timeoutMs || 120000, signal: options.signal });
    if (result.exitCode !== 0 && !result.stdout.trim()) return { isError: true, content: [{ type: 'text', text: `ast-grep 执行失败（退出码 ${result.exitCode}）：${result.stderr.trim()}` }] };
    const rows = result.stdout.split(/\r?\n/).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const clipped = rows.slice(0, maxResults);
    const output = clipped.map(row => ({
      file: row.file, line: row.range?.start?.line, column: row.range?.start?.column,
      match: row.text, ...(row.metaVariables?.transformed ? { transformed: row.metaVariables.transformed } : {}),
    }));
    return { content: [{ type: 'text', text: JSON.stringify({ mode: args.rewrite === undefined ? 'search' : 'preview', count: rows.length, truncated: rows.length > maxResults, matches: output }) }] };
  }
}
