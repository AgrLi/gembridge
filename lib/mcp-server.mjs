import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactSensitiveText } from './mcp-client.mjs';

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL = '2025-03-26';
const SERVER_INFO = Object.freeze({ name: 'gembridge', version: '1.0.0' });
const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const NGROK_URL_RE = /https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|dev|io)/i;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 128;

export function generateTunnelToken() {
  return randomBytes(24).toString('hex');
}

export function maskUrlToken(url, token) {
  if (!url) return '';
  if (!token) return url;
  return url.replaceAll(token, `${token.slice(0, 4)}••••••••${token.slice(-4)}`);
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isExecutable(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    accessSync(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function getGembridgeBinDir() {
  const userDataDir = process.env.AGY_GEMBRIDGE_DATA_DIR
    || process.env.AGY_ANTIGRAVITY_GEMINI_BROWSER_DATA_DIR
    || join(homedir(), '.gemini', 'config', 'gembridge');
  return join(userDataDir, 'bin');
}

export function getTunnelDownloadSpec(tool, { platform = process.platform, arch = process.arch, binDir = getGembridgeBinDir() } = {}) {
  const normalized = tool === 'cloudflare-quick' || tool === 'cloudflare-named' ? 'cloudflared' : String(tool || '').trim().toLowerCase();
  if (normalized !== 'cloudflared' && normalized !== 'ngrok') {
    throw new Error('仅支持一键下载 cloudflared 或 ngrok');
  }
  if (platform !== 'win32') {
    throw new Error('当前一键下载仅支持 Windows 平台，请手动安装对应客户端');
  }
  if (normalized === 'cloudflared') {
    const file = arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
    return {
      tool: 'cloudflared',
      url: `https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`,
      archive: false,
      entryName: '',
      targetPath: join(binDir, 'cloudflared.exe'),
    };
  }
  const ngrokArch = arch === 'arm64' ? 'arm64' : (arch === 'ia32' ? '386' : 'amd64');
  return {
    tool: 'ngrok',
    url: `https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-${ngrokArch}.zip`,
    archive: true,
    entryName: 'ngrok.exe',
    targetPath: join(binDir, 'ngrok.exe'),
  };
}

// 通过 Windows PowerShell + .NET HttpClient 流式下载，自动遵循 Windows 系统代理（如 Clash）
const WINDOWS_DOWNLOAD_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$ProgressPreference = "SilentlyContinue"',
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
  'try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor 12288 } catch { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }',
  'Add-Type -AssemblyName System.Net.Http',
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$url = $env:GB_DL_URL',
  '$target = $env:GB_DL_TARGET',
  '$isArchive = $env:GB_DL_ARCHIVE -eq "1"',
  '$entryName = $env:GB_DL_ENTRY',
  '$dir = Split-Path -Parent $target',
  'if (!(Test-Path -LiteralPath $dir -PathType Container)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
  '$stamp = [Guid]::NewGuid().ToString("N").Substring(0, 8)',
  '$downloadTmp = "$target.$stamp.part"',
  '$exeTmp = "$target.$stamp.exe"',
  '$handler = New-Object System.Net.Http.HttpClientHandler',
  '$handler.AllowAutoRedirect = $true',
  '$handler.UseProxy = $true',
  '$client = New-Object System.Net.Http.HttpClient($handler)',
  '$client.Timeout = [TimeSpan]::FromMinutes(10)',
  '$client.DefaultRequestHeaders.UserAgent.ParseAdd("GemBridge/1.0.0")',
  'try {',
  '  $resp = $client.GetAsync($url, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()',
  '  if (!$resp.IsSuccessStatusCode) { throw ("HTTP " + [int]$resp.StatusCode + " " + $resp.ReasonPhrase) }',
  '  $total = if ($null -ne $resp.Content.Headers.ContentLength) { [int64]$resp.Content.Headers.ContentLength } else { 0 }',
  '  $inStream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()',
  '  $outStream = [IO.File]::Create($downloadTmp)',
  '  try {',
  '    $buf = New-Object byte[] 65536',
  '    [int64]$done = 0',
  '    $lastEmit = [DateTime]::UtcNow.AddSeconds(-1)',
  '    while (($read = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {',
  '      $outStream.Write($buf, 0, $read)',
  '      $done += $read',
  '      $now = [DateTime]::UtcNow',
  '      if (($now - $lastEmit).TotalMilliseconds -ge 250) {',
  '        [Console]::Out.WriteLine("PROGRESS $done $total")',
  '        $lastEmit = $now',
  '      }',
  '    }',
  '    [Console]::Out.WriteLine("PROGRESS $done $total")',
  '  } finally {',
  '    $outStream.Dispose()',
  '    $inStream.Dispose()',
  '    $resp.Dispose()',
  '  }',
  '  $finalCandidate = $downloadTmp',
  '  if ($isArchive) {',
  '    [Console]::Out.WriteLine("STAGE extracting")',
  '    $zip = [System.IO.Compression.ZipFile]::OpenRead($downloadTmp)',
  '    try {',
  '      $entry = $zip.Entries | Where-Object { $_.Name -ieq $entryName } | Select-Object -First 1',
  '      if (!$entry) { throw "压缩包中未找到 $entryName" }',
  '      $zs = $entry.Open()',
  '      $es = [IO.File]::Create($exeTmp)',
  '      try { $zs.CopyTo($es) } finally { $es.Dispose(); $zs.Dispose() }',
  '    } finally { $zip.Dispose() }',
  '    $finalCandidate = $exeTmp',
  '  }',
  '  $hdr = New-Object byte[] 2',
  '  $fs = [IO.File]::OpenRead($finalCandidate)',
  '  try { $n = $fs.Read($hdr, 0, 2) } finally { $fs.Dispose() }',
  '  if ($n -lt 2 -or $hdr[0] -ne 0x4D -or $hdr[1] -ne 0x5A) { throw "下载的文件不是有效的 Windows 可执行程序（请检查网络或代理设置）" }',
  '  Move-Item -LiteralPath $finalCandidate -Destination $target -Force',
  '  [Console]::Out.WriteLine("DONE $target")',
  '} catch {',
  '  [Console]::Error.WriteLine($_.Exception.Message)',
  '  exit 1',
  '} finally {',
  '  $client.Dispose()',
  '  $handler.Dispose()',
  '  if (Test-Path -LiteralPath $downloadTmp) { Remove-Item -LiteralPath $downloadTmp -Force -ErrorAction SilentlyContinue }',
  '  if (Test-Path -LiteralPath $exeTmp) { Remove-Item -LiteralPath $exeTmp -Force -ErrorAction SilentlyContinue }',
  '}',
].join('\n');

export function resolveCloudflaredPath(configuredPath = '') {
  const candidates = [];
  if (configuredPath && typeof configuredPath === 'string' && configuredPath.trim()) {
    candidates.push(configuredPath.trim());
  }
  const userDataDir = process.env.AGY_GEMBRIDGE_DATA_DIR
    || process.env.AGY_ANTIGRAVITY_GEMINI_BROWSER_DATA_DIR
    || join(homedir(), '.gemini', 'config', 'gembridge');
  const legacyDataDir = join(homedir(), '.gemini', 'config', 'antigravity-gemini-browser');
  candidates.push(
    join(userDataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
    join(legacyDataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
  );
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      join(programFilesX86, 'cloudflared', 'cloudflared.exe'),
      join(programFiles, 'cloudflared', 'cloudflared.exe'),
      localAppData ? join(localAppData, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe') : '',
    );
  } else {
    candidates.push('/usr/local/bin/cloudflared', '/opt/homebrew/bin/cloudflared', '/usr/bin/cloudflared');
  }
  for (const item of candidates) {
    if (isExecutable(item)) return item;
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const names = process.platform === 'win32' ? ['cloudflared.exe', 'cloudflared.cmd', 'cloudflared'] : ['cloudflared'];
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const name of names) {
      const full = join(trimmed, name);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

export function resolveNgrokPath(configuredPath = '') {
  const candidates = [];
  if (configuredPath && typeof configuredPath === 'string' && configuredPath.trim()) candidates.push(configuredPath.trim());
  const userDataDir = process.env.AGY_GEMBRIDGE_DATA_DIR
    || process.env.AGY_ANTIGRAVITY_GEMINI_BROWSER_DATA_DIR
    || join(homedir(), '.gemini', 'config', 'gembridge');
  const legacyDataDir = join(homedir(), '.gemini', 'config', 'antigravity-gemini-browser');
  candidates.push(
    join(userDataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok'),
    join(legacyDataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok'),
  );
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    candidates.push(
      localAppData ? join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ngrok.exe') : '',
      localAppData ? join(localAppData, 'Programs', 'ngrok', 'ngrok.exe') : '',
      join(programFiles, 'ngrok', 'ngrok.exe'),
      join(programFilesX86, 'ngrok', 'ngrok.exe'),
    );
  }
  for (const item of candidates) {
    if (isExecutable(item)) return item;
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const names = process.platform === 'win32' ? ['ngrok.exe', 'ngrok.cmd', 'ngrok'] : ['ngrok'];
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const name of names) {
      const full = join(trimmed, name);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

export function resolveTailscalePath(configuredPath = '') {
  const candidates = [];
  if (configuredPath && typeof configuredPath === 'string' && configuredPath.trim()) candidates.push(configuredPath.trim());
  const userDataDir = process.env.AGY_GEMBRIDGE_DATA_DIR
    || process.env.AGY_ANTIGRAVITY_GEMINI_BROWSER_DATA_DIR
    || join(homedir(), '.gemini', 'config', 'gembridge');
  const legacyDataDir = join(homedir(), '.gemini', 'config', 'antigravity-gemini-browser');
  candidates.push(
    join(userDataDir, 'bin', process.platform === 'win32' ? 'tailscale.exe' : 'tailscale'),
    join(legacyDataDir, 'bin', process.platform === 'win32' ? 'tailscale.exe' : 'tailscale'),
  );
  if (process.platform === 'win32') {
    candidates.push('C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe');
  } else {
    candidates.push('/usr/bin/tailscale', '/usr/local/bin/tailscale');
  }
  for (const item of candidates) {
    if (isExecutable(item)) return item;
  }
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const names = process.platform === 'win32' ? ['tailscale.exe', 'tailscale.cmd', 'tailscale'] : ['tailscale'];
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    for (const name of names) {
      const full = join(trimmed, name);
      if (isExecutable(full)) return full;
    }
  }
  return null;
}

function extractTunnelOrigin(provider, line) {
  if (provider === 'cloudflare-quick') {
    const m = line.match(TRY_CLOUDFLARE_RE);
    return m ? m[0] : '';
  }
  return '';
}

async function readBodyText(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { status: 413 });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Authorization',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
  };
}

function formatMcpTool(tool) {
  const schema = tool.inputSchema && typeof tool.inputSchema === 'object'
    ? { type: 'object', properties: {}, ...tool.inputSchema }
    : { type: 'object', properties: {} };
  const serverLabel = tool.serverId === 'workspace' ? '本地工作区' : (tool.serverName || tool.serverId);
  const desc = tool.description ? `[${serverLabel}] ${tool.description}` : `[${serverLabel}] ${tool.name}`;
  const item = {
    name: tool.qualifiedName,
    description: desc,
    inputSchema: schema,
  };
  if (tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)) item.outputSchema = tool.outputSchema;
  if (tool.annotations && typeof tool.annotations === 'object' && Object.keys(tool.annotations).length) {
    item.annotations = tool.annotations;
  }
  return item;
}

function rpcErrorResponse(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
      return;
    } catch {
      // 回退到 child.kill()
    }
  }
  try { child.kill('SIGTERM'); } catch {}
}

export class NativeMcpTunnel {
  constructor({ mcp, getConfig, onChange = () => {}, spawnImpl = spawn, execFileImpl = execFile, reconnectBaseDelayMs = 2000, reconnectMaxDelayMs = 30000 } = {}) {
    this.mcp = mcp;
    this.getConfig = getConfig || (() => ({}));
    this.onChange = onChange;
    this.spawnImpl = spawnImpl;
    this.execFileImpl = execFileImpl;
    this.httpServer = null;
    this.localPort = null;
    this.token = '';
    this.sessions = new Map();
    this.child = null;
    this.state = 'stopped';
    this.activeProvider = '';
    this.publicOrigin = '';
    this.lastError = '';
    this.startedAt = null;
    this.requestCount = 0;
    this.toolCallCount = 0;
    this.lastRequestAt = null;
    this.stopping = false;
    this.reconnectBaseDelayMs = reconnectBaseDelayMs;
    this.reconnectMaxDelayMs = reconnectMaxDelayMs;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.nextReconnectAt = null;
    this.lastStartOptions = null;
    this.downloads = new Map();
    this.downloadChildren = new Map();
  }

  _emitChange() {
    try { this.onChange(this.getStatus()); } catch {}
  }

  _getEffectiveConfig() {
    const cfg = this.getConfig() || {};
    return {
      defaultTimeoutMs: cfg.defaultTimeoutMs ?? 180000,
      maxOutputChars: cfg.maxOutputChars ?? 16000,
      outboundRedaction: { enabled: cfg.outboundRedaction?.enabled !== false },
      nativeTunnel: cfg.nativeTunnel || {},
      asyncTasks: { enabled: cfg.asyncTasks?.enabled !== false, autoAsyncAfterMs: cfg.asyncTasks?.autoAsyncAfterMs ?? 25000 },
      toolDiscovery: { mode: cfg.toolDiscovery?.mode ?? 'auto', autoThreshold: cfg.toolDiscovery?.autoThreshold ?? 24, keepBuiltinDirect: cfg.toolDiscovery?.keepBuiltinDirect !== false },
    };
  }

  _matchAuth(reqUrl) {
    if (!this.token) return false;
    let parsed;
    try {
      parsed = new URL(reqUrl || '/', 'http://127.0.0.1');
    } catch {
      return false;
    }
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    // 方式 1（推荐，Gemini 官方弹窗直接填）：/mcp/<token>
    if (pathname.startsWith('/mcp/')) {
      const seg = pathname.slice('/mcp/'.length);
      if (seg && !seg.includes('/') && safeEqualText(seg, this.token)) return true;
    }
    // 方式 2（兼容查询参数）：/mcp?token=<token>
    if (pathname === '/mcp') {
      const qToken = parsed.searchParams.get('token') || '';
      if (qToken && safeEqualText(qToken, this.token)) return true;
    }
    return false;
  }

  _createSession(protocolVersion) {
    const id = randomUUID();
    this.sessions.set(id, { protocolVersion, createdAt: Date.now() });
    if (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    return id;
  }

  async _handleRpcMessage(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { response: rpcErrorResponse(message?.id, -32600, '无效的 JSON-RPC 2.0 请求') };
    }
    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
    const { id, method, params = {} } = message;

    // 通知类消息不返回响应体
    if (!hasId) {
      if (method === 'notifications/cancelled' && params?.requestId != null) {
        // 可忽略无映射的取消通知
      }
      return { response: null };
    }

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : DEFAULT_PROTOCOL;
      const sessionId = this._createSession(protocolVersion);
      return {
        sessionId,
        protocolVersion,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
	            instructions: this._instructions(),
          },
        },
      };
    }

    if (method === 'ping') {
      return { response: { jsonrpc: '2.0', id, result: {} } };
    }

    if (method === 'tools/list') {
      const allTools = this.mcp.listTools({ includeDisabled: false });
      const progressive = this.isProgressiveDiscoveryActive(allTools);
      let exposed = allTools;
      if (progressive) {
        exposed = this._getEffectiveConfig().toolDiscovery.keepBuiltinDirect
          ? allTools.filter((tool) => tool.serverId === 'workspace')
          : [];
        exposed = [...exposed, ...this._gatewayTools(true)];
      } else if (this._getEffectiveConfig().asyncTasks.enabled) {
        exposed = [...exposed, ...this._gatewayTools(false).filter((tool) => tool.name.startsWith('gateway__') && /(?:task)/.test(tool.name))];
      }
      const tools = exposed.map((tool) => tool.qualifiedName ? formatMcpTool(tool) : tool);
      return { response: { jsonrpc: '2.0', id, result: { tools } } };
    }

    if (method === 'tools/call') {
      const name = typeof params?.name === 'string' ? params.name.trim() : '';
      const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
      if (!name) {
        return { response: rpcErrorResponse(id, -32602, '缺少工具名称 name') };
      }
      const cfg = this._getEffectiveConfig();
      this.toolCallCount += 1;
      try {
        const res = await this._callGatewayTool(name, args, cfg) ?? await (args._async === true && cfg.asyncTasks.enabled
          ? this.mcp.startTask(name, Object.fromEntries(Object.entries(args).filter(([key]) => key !== '_async')), { timeoutMs: cfg.defaultTimeoutMs })
          : cfg.asyncTasks.enabled
            ? this.mcp.callToolWithAutoAsync(name, Object.fromEntries(Object.entries(args).filter(([key]) => key !== '_async')), { timeoutMs: cfg.defaultTimeoutMs, maxOutputChars: cfg.maxOutputChars, autoAsyncAfterMs: cfg.asyncTasks.autoAsyncAfterMs })
            : this.mcp.callTool(name, Object.fromEntries(Object.entries(args).filter(([key]) => key !== '_async')), { timeoutMs: cfg.defaultTimeoutMs, maxOutputChars: cfg.maxOutputChars }));
        const summary = res.text || (res.taskId ? `后台任务已启动：${res.taskId}。可调用 gateway__get_task 查询，或 gateway__cancel_task 取消。` : JSON.stringify(res));
        const content = Array.isArray(res.content) ? res.content : [{ type: 'text', text: summary || '(执行完成，无文本输出)' }];
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              content,
              isError: Boolean(res.isError),
              ...(res.structuredContent && typeof res.structuredContent === 'object' ? { structuredContent: res.structuredContent } : res.taskId ? { structuredContent: res } : {}),
            },
          },
        };
      } catch (err) {
        return {
          response: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `工具调用失败：${cfg.outboundRedaction.enabled !== false ? redactSensitiveText(err?.message || String(err)).text : (err?.message || String(err))}` }],
              isError: true,
            },
          },
        };
      }
    }

    if (method === 'resources/list') {
      return { response: { jsonrpc: '2.0', id, result: { resources: [] } } };
    }
    if (method === 'resources/templates/list') {
      return { response: { jsonrpc: '2.0', id, result: { resourceTemplates: [] } } };
    }
    if (method === 'prompts/list') {
      return { response: { jsonrpc: '2.0', id, result: { prompts: [] } } };
    }

    return { response: rpcErrorResponse(id, -32601, `不支持的方法：${method}`) };
  }

  _gatewayTools(progressive) {
    const tools = [];
    if (progressive) {
      tools.push(
        { name: 'gateway__search_tools', description: '按关键词搜索可用 MCP 工具并返回完整参数 Schema。', annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: 'object', properties: { query: { type: 'string' }, server_id: { type: 'string' }, limit: { type: 'integer' } } } },
        { name: 'gateway__invoke_tool', description: '调用任意已启用 MCP 工具。', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, arguments: { type: 'object' }, async: { type: 'boolean' } }, required: ['tool_name'] } },
      );
    }
    if (this._getEffectiveConfig().asyncTasks.enabled) {
      tools.push(
        { name: 'gateway__start_task', description: '显式将工具调用放入后台执行。', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, arguments: { type: 'object' }, timeout_ms: { type: 'integer' } }, required: ['tool_name'] } },
        { name: 'gateway__get_task', description: '查询后台任务，可短暂等待。', annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, wait_ms: { type: 'integer' } }, required: ['task_id'] } },
        { name: 'gateway__cancel_task', description: '取消正在运行的后台任务。', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } },
        { name: 'gateway__list_tasks', description: '列出最近的后台任务。', annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: 'object', properties: {} } },
      );
    }
    return tools;
  }

  isProgressiveDiscoveryActive(allTools = this.mcp.listTools({ includeDisabled: false })) {
    const cfg = this._getEffectiveConfig().toolDiscovery;
    if (cfg.mode === 'progressive') return true;
    if (cfg.mode === 'direct') return false;
    return allTools.length > cfg.autoThreshold && allTools.some((tool) => tool.serverId !== 'workspace');
  }

  _instructions() {
    const allTools = this.mcp.listTools({ includeDisabled: false });
    const progressive = this.isProgressiveDiscoveryActive(allTools);
    return `已连接到本地 Antigravity MCP。当前启用 ${allTools.length} 个工具，渐进式发现${progressive ? '已开启' : '未开启'}。${progressive ? '请先用 gateway__search_tools 搜索，再用 gateway__invoke_tool 调用。' : '工具可直接调用。'}${this._getEffectiveConfig().asyncTasks.enabled ? '后台任务可用 gateway__start_task、gateway__get_task、gateway__cancel_task、gateway__list_tasks 管理。' : ''}`;
  }

  async _callGatewayTool(name, args, cfg) {
    if (['gateway__start_task', 'gateway__get_task', 'gateway__cancel_task', 'gateway__list_tasks'].includes(name) && !cfg.asyncTasks.enabled) {
      throw new Error('后台异步任务功能已禁用');
    }
    if (name === 'gateway__search_tools') {
      const matches = this.mcp.searchTools({ query: args.query ?? '', serverId: args.server_id ?? '', limit: args.limit ?? 15 });
      const all = this.mcp.listTools();
      return { content: [{ type: 'text', text: JSON.stringify(matches.map((tool) => ({ ...tool, inputSchema: all.find((item) => item.qualifiedName === tool.qualifiedName)?.inputSchema ?? {} }))) }] };
    }
    if (name === 'gateway__invoke_tool') {
      const toolName = typeof args.tool_name === 'string' ? args.tool_name.trim() : '';
      if (!toolName || toolName.startsWith('gateway__')) throw new Error('tool_name 必须是非空工具名称且不能以 gateway__ 开头');
      const toolArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
      if (args.async === true && cfg.asyncTasks.enabled) return this.mcp.startTask(toolName, toolArgs, { timeoutMs: cfg.defaultTimeoutMs });
      return cfg.asyncTasks.enabled
        ? this.mcp.callToolWithAutoAsync(toolName, toolArgs, { timeoutMs: cfg.defaultTimeoutMs, maxOutputChars: cfg.maxOutputChars, autoAsyncAfterMs: cfg.asyncTasks.autoAsyncAfterMs })
        : this.mcp.callTool(toolName, toolArgs, { timeoutMs: cfg.defaultTimeoutMs, maxOutputChars: cfg.maxOutputChars });
    }
    if (name === 'gateway__start_task') {
      const toolName = typeof args.tool_name === 'string' ? args.tool_name.trim() : '';
      if (!toolName || toolName.startsWith('gateway__')) throw new Error('tool_name 必须是非空工具名称且不能以 gateway__ 开头');
      return this.mcp.startTask(toolName, args.arguments ?? {}, { timeoutMs: args.timeout_ms ?? cfg.defaultTimeoutMs });
    }
    if (name === 'gateway__get_task') {
      const result = await this.mcp.getTask(args.task_id, { waitMs: args.wait_ms ?? 0 });
      if (result?.status === 'error' || result?.status === 'not_found') {
        const error = result.error || '后台任务执行失败';
        return { ...result, isError: true, text: error, content: [{ type: 'text', text: error }] };
      }
      return result;
    }
    if (name === 'gateway__cancel_task') return this.mcp.cancelTask(args.task_id);
    if (name === 'gateway__list_tasks') return { content: [{ type: 'text', text: JSON.stringify(this.mcp.listTasks()) }] };
    return null;
  }

  async _handleHttp(req, res) {
    const cors = corsHeaders(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    // 未命中随机密钥路径（包括 /.well-known/* 探测）统一返回 404，避免暴露端点或触发 OAuth 401
    if (!this._matchAuth(req.url)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not Found');
      return;
    }

    this.requestCount += 1;
    this.lastRequestAt = new Date().toISOString();

    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (typeof sid === 'string' && sid) this.sessions.delete(sid);
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (req.method === 'GET') {
      res.writeHead(405, { ...cors, Allow: 'POST, DELETE, OPTIONS' });
      res.end('Method Not Allowed');
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { ...cors, Allow: 'POST, DELETE, OPTIONS' });
      res.end('Method Not Allowed');
      return;
    }

    let raw;
    try {
      raw = await readBodyText(req);
    } catch (err) {
      return sendJson(res, err.status || 400, rpcErrorResponse(null, -32700, err.message || '读取请求失败'), cors);
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, rpcErrorResponse(null, -32700, 'JSON 解析失败'), cors);
    }

    const extraHeaders = { ...cors };
    if (Array.isArray(payload)) {
      if (!payload.length) {
        return sendJson(res, 400, rpcErrorResponse(null, -32600, '空的批量请求'), cors);
      }
      const results = [];
      for (const item of payload) {
        const handled = await this._handleRpcMessage(item);
        if (handled.sessionId) extraHeaders['Mcp-Session-Id'] = handled.sessionId;
        if (handled.protocolVersion) extraHeaders['MCP-Protocol-Version'] = handled.protocolVersion;
        if (handled.response) results.push(handled.response);
      }
      if (!results.length) {
        res.writeHead(202, extraHeaders);
        res.end();
        return;
      }
      return sendJson(res, 200, results, extraHeaders);
    }

    const handled = await this._handleRpcMessage(payload);
    if (handled.sessionId) extraHeaders['Mcp-Session-Id'] = handled.sessionId;
    if (handled.protocolVersion) extraHeaders['MCP-Protocol-Version'] = handled.protocolVersion;
    if (!handled.response) {
      res.writeHead(202, extraHeaders);
      res.end();
      return;
    }
    return sendJson(res, 200, handled.response, extraHeaders);
  }

  async ensureLocalServer(token, preferredPort = 0) {
    if (token) this.token = token;
    if (!this.token) this.token = generateTunnelToken();
    if (this.httpServer && this.localPort && (!preferredPort || this.localPort === preferredPort)) return this.localPort;
    if (this.httpServer) {
      const oldServer = this.httpServer;
      this.httpServer = null;
      this.localPort = null;
      await new Promise((resolve) => {
        try {
          oldServer.close(() => resolve());
          oldServer.closeAllConnections?.();
        } catch { resolve(); }
      });
    }
    const server = createServer((req, res) => {
      void this._handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, 500, rpcErrorResponse(null, -32603, err?.message || '内部错误'));
        } else {
          res.destroy();
        }
      });
    });
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        if (err?.code === 'EADDRINUSE' && preferredPort) {
          reject(Object.assign(new Error(`本机端口 127.0.0.1:${preferredPort} 已被占用（可能是上次未退出的残留隧道进程或其他程序占用），请释放该端口或更换本机固定端口`), { code: 'EADDRINUSE' }));
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(preferredPort, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    const addr = server.address();
    this.httpServer = server;
    this.localPort = typeof addr === 'object' && addr ? addr.port : null;
    return this.localPort;
  }

  setToken(token) {
    if (!token || typeof token !== 'string') return;
    if (token !== this.token) {
      this.token = token;
      this.sessions.clear();
      this._emitChange();
    }
  }

  clearError() {
    if (this.state === 'error' || this.lastError) {
      if (this.state === 'error') this.state = 'stopped';
      this.lastError = '';
      this._emitChange();
    }
  }

  _spawnProvider(provider, port, { cloudflaredPath, cloudflareTunnelToken, ngrokPath, ngrokAuthToken, ngrokDomain, tailscalePath, timeoutMs, cloudflarePublicUrl }) {
    let bin;
    let args;
    let originFromStatus = '';
    let env;
    if (provider === 'cloudflare-quick' || provider === 'cloudflare-named') {
      bin = resolveCloudflaredPath(cloudflaredPath || '');
      if (!bin) return Promise.reject(new Error('未找到 cloudflared，请安装或配置可执行文件路径'));
      if (provider === 'cloudflare-quick') {
        args = ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'];
      } else {
        if (!cloudflareTunnelToken || !cloudflarePublicUrl) {
          return Promise.reject(new Error('Cloudflare 命名隧道必须配置隧道令牌和 HTTPS 公网地址'));
        }
        args = ['tunnel', '--no-autoupdate', 'run', '--token', cloudflareTunnelToken];
      }
    } else if (provider === 'ngrok') {
      bin = resolveNgrokPath(ngrokPath || '');
      if (!bin) return Promise.reject(new Error('未找到 ngrok，请安装 ngrok 或放到用户配置目录 bin/ngrok.exe'));
      args = ['http', `http://127.0.0.1:${port}`, '--log', 'stdout', '--log-format', 'json'];
      if (ngrokDomain) args.push('--domain', ngrokDomain);
      if (ngrokAuthToken) env = { ...process.env, NGROK_AUTHTOKEN: ngrokAuthToken };
    } else if (provider === 'tailscale') {
      bin = resolveTailscalePath(tailscalePath || '');
      if (!bin) return Promise.reject(new Error('未找到 Tailscale，请先安装并登录 Tailscale 客户端'));
      args = ['funnel', String(port)];
    } else {
      return Promise.reject(new Error('不支持的原生隧道通道'));
    }

    const startChild = () => this.spawnImpl(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(env ? { env } : {}),
    });
    const begin = async () => {
      if (provider === 'tailscale') {
        const status = await new Promise((resolve, reject) => {
          this.execFileImpl(bin, ['status', '--json'], { windowsHide: true, timeout: 10000 }, (err, stdout) => {
            if (err) return reject(new Error('读取 Tailscale 状态失败，请确认客户端已登录'));
            try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Tailscale 状态响应格式无效')); }
          });
        });
        const dnsName = String(status?.Self?.DNSName || '').replace(/\.+$/, '');
        if (status?.BackendState !== 'Running' || !dnsName) throw new Error('Tailscale 未运行或尚未分配设备域名，请先登录客户端');
        originFromStatus = `https://${dnsName}`;
      }
      return startChild();
    };
    const childPromise = begin();
    return childPromise.then((child) => this._waitProvider(provider, child, { timeoutMs, cloudflareTunnelToken, ngrokAuthToken, cloudflarePublicUrl, originFromStatus }));
  }

  _waitProvider(provider, child, { timeoutMs, cloudflareTunnelToken, ngrokAuthToken, cloudflarePublicUrl, originFromStatus }) {
    this.child = child;
    this.activeProvider = provider;

    return new Promise((resolve, reject) => {
      let settled = false;
      const lastLines = [];
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killProcessTree(child);
        reject(new Error(`${provider} 隧道等待就绪超时`));
      }, timeoutMs);
      timer.unref?.();
      const tailscaleReadyTimer = provider === 'tailscale' ? setTimeout(() => {
        if (!settled && child.exitCode == null && !lastLines.length) {
          settled = true;
          clearTimeout(timer);
          resolve({ origin: originFromStatus, provider });
        }
      }, 1500) : null;
      tailscaleReadyTimer?.unref?.();

      const onText = (chunk) => {
        const text = String(chunk);
        for (const line of text.split(/\r?\n/)) {
          let clean = line.trim();
          if (!clean) continue;
          if (cloudflareTunnelToken) clean = clean.replaceAll(cloudflareTunnelToken, '***');
          if (ngrokAuthToken) clean = clean.replaceAll(ngrokAuthToken, '***');
          lastLines.push(clean);
          if (lastLines.length > 8) lastLines.shift();
          if (provider === 'tailscale' && /https:\/\/login\.tailscale\.com\/\S+/i.test(clean) && !settled) {
            const link = clean.match(/https:\/\/login\.tailscale\.com\/\S+/i)?.[0] || '';
            settled = true;
            clearTimeout(timer);
            if (tailscaleReadyTimer) clearTimeout(tailscaleReadyTimer);
            killProcessTree(child);
            reject(new Error(`请在浏览器打开此链接启用 Tailscale Funnel：${link}`));
            continue;
          }
          const origin = extractTunnelOrigin(provider, clean);
          let resolvedOrigin = origin;
          if (provider === 'cloudflare-named' && /Registered tunnel connection|Connection .* registered|Started serving/i.test(clean)) {
            resolvedOrigin = new URL(cloudflarePublicUrl).origin;
          }
          if (provider === 'ngrok') {
            try {
              const parsed = JSON.parse(clean);
              if (typeof parsed.url === 'string' && parsed.url.startsWith('https://')) resolvedOrigin = new URL(parsed.url).origin;
            } catch {}
            if (!resolvedOrigin) {
              const m = clean.match(NGROK_URL_RE);
              if (m) resolvedOrigin = m[0];
            }
          }
          if (provider === 'tailscale' && (/https:\/\/[^\s]+\.ts\.net/i.test(clean) || /Available on the internet|Funnel on/i.test(clean))) {
            resolvedOrigin = originFromStatus;
          }
          if (resolvedOrigin && !settled) {
            settled = true;
            clearTimeout(timer);
            if (tailscaleReadyTimer) clearTimeout(tailscaleReadyTimer);
            resolve({ origin: resolvedOrigin, provider });
          }
        }
      };

      child.stdout?.on('data', onText);
      child.stderr?.on('data', onText);

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (tailscaleReadyTimer) clearTimeout(tailscaleReadyTimer);
        const detail = String(err?.message || '').replace(cloudflareTunnelToken || '\0', '***').replace(ngrokAuthToken || '\0', '***');
        reject(new Error(`启动 ${provider} 失败：${detail}`));
      });

      child.once('exit', (code, signal) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (tailscaleReadyTimer) clearTimeout(tailscaleReadyTimer);
          const detail = lastLines.slice(-2).join(' | ').slice(0, 240);
          const friendly = provider === 'cloudflare-quick' && /429/.test(detail)
            ? 'Cloudflare 快捷隧道当前出口 IP 被 429 限流，请切换至 Cloudflare 命名隧道、ngrok 或 Tailscale Funnel'
            : provider === 'ngrok' ? (() => {
                try {
                  const parsed = JSON.parse(detail.split(' | ').at(-1));
                  return parsed.err ? `ngrok 启动失败：${String(parsed.err).slice(0, 200)}` : '';
                } catch { return ''; }
              })() : '';
          reject(new Error(friendly || `${provider} 已退出（${signal ?? code}）${detail ? `：${detail}` : ''}`));
        } else if (!this.stopping && this.child === child) {
          this.child = null;
          void this._handleUnexpectedExit(provider, code, signal);
        }
      });
    });
  }

  async _handleUnexpectedExit(provider, code, signal) {
    const cfg = this._getEffectiveConfig().nativeTunnel;
    const maxAttempts = cfg.maxReconnectAttempts ?? 10;
    if (cfg.autoReconnect === false || (maxAttempts !== 0 && this.reconnectAttempt >= maxAttempts)) {
      this.publicOrigin = '';
      this.activeProvider = '';
      this.state = 'error';
      this.lastError = `原生 MCP 隧道（${provider}）已断开（${signal ?? code}），自动重连${cfg.autoReconnect === false ? '已关闭' : '次数已达上限'}`;
      this._emitChange();
      return;
    }
    this.reconnectAttempt += 1;
    const attempt = this.reconnectAttempt;
    const waitMs = Math.min(this.reconnectMaxDelayMs, this.reconnectBaseDelayMs * (2 ** (attempt - 1)));
    this.state = 'reconnecting';
    this.lastError = `原生 MCP 隧道已断开，${waitMs} 毫秒后进行第 ${attempt} 次重连`;
    this.nextReconnectAt = new Date(Date.now() + waitMs).toISOString();
    this._emitChange();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopping || !this.httpServer || !this.localPort) return;
      try {
        const started = await this._spawnProvider(provider, this.localPort, this.lastStartOptions);
        if (this.stopping) return;
        this.publicOrigin = started.origin;
        this.activeProvider = started.provider;
        this.state = 'running';
        this.reconnectAttempt = 0;
        this.nextReconnectAt = null;
        this.lastError = '';
        this.startedAt = new Date().toISOString();
        this._emitChange();
      } catch (err) {
        const message = err?.message || '隧道重连失败';
        const permanent = /未找到|必须配置|请在浏览器打开|429 限流|需先安装并登录/i.test(message);
        if (permanent || (maxAttempts !== 0 && this.reconnectAttempt >= maxAttempts)) {
          this.state = 'error';
          this.publicOrigin = '';
          this.activeProvider = '';
          this.nextReconnectAt = null;
          this.lastError = message;
          this._emitChange();
          return;
        }
        this.child = null;
        void this._handleUnexpectedExit(provider, '重连失败', null);
      }
    }, waitMs);
    this.reconnectTimer.unref?.();
  }

  async start({ token, cloudflaredPath, ngrokPath, tailscalePath, provider, timeoutMs = 20000 } = {}) {
    if (this.state === 'starting' || this.state === 'running' || this.state === 'reconnecting') {
      return this.getStatus();
    }
    const cfg = this._getEffectiveConfig().nativeTunnel;
    const desired = provider || cfg.provider || 'cloudflare-quick';

    this.stopping = false;
    this.lastError = '';
    this.publicOrigin = '';
    this.activeProvider = '';
    this.state = 'starting';
    this._emitChange();

    try {
      const preferredPort = desired === 'cloudflare-named' ? (cfg.localPort || 8765) : (cfg.localPort || 0);
      const port = await this.ensureLocalServer(token || cfg.token || this.token || generateTunnelToken(), preferredPort);
      this.lastStartOptions = {
        cloudflaredPath: cloudflaredPath || cfg.cloudflaredPath || '',
        cloudflareTunnelToken: cfg.cloudflareTunnelToken || '',
        cloudflarePublicUrl: cfg.cloudflarePublicUrl || '',
        ngrokPath: ngrokPath || cfg.ngrokPath || '',
        ngrokAuthToken: cfg.ngrokAuthToken || '',
        ngrokDomain: cfg.ngrokDomain || '',
        tailscalePath: tailscalePath || cfg.tailscalePath || '',
        timeoutMs,
      };
      const started = await this._spawnProvider(desired, port, this.lastStartOptions);

      this.publicOrigin = started.origin;
      this.activeProvider = started.provider;
      this.state = 'running';
      this.startedAt = new Date().toISOString();
      this.lastError = '';
      this._emitChange();
      return this.getStatus();
    } catch (err) {
      let message = err?.message || '启动原生 MCP 隧道失败';
      for (const secret of [cfg.cloudflareTunnelToken, cfg.ngrokAuthToken]) {
        if (secret) message = message.replaceAll(secret, '***');
      }
      await this.stop({ keepError: true });
      this.state = 'error';
      this.lastError = message;
      this._emitChange();
      if (message !== (err?.message || '')) throw new Error(message);
      throw err;
    }
  }

  async stop({ keepError = false } = {}) {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.nextReconnectAt = null;
    this.reconnectAttempt = 0;
    const child = this.child;
    const stoppedProvider = this.activeProvider;
    this.child = null;
    if (child) killProcessTree(child);
    if (stoppedProvider === 'tailscale') {
      const bin = resolveTailscalePath(this._getEffectiveConfig().nativeTunnel.tailscalePath || '');
      if (bin) {
        try { this.execFileImpl(bin, ['funnel', '--https=443', 'off'], { windowsHide: true }, () => {}); } catch {}
      }
    }

    const server = this.httpServer;
    this.httpServer = null;
    this.localPort = null;
    this.sessions.clear();
    if (server) {
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
          server.closeAllConnections?.();
        } catch {
          resolve();
        }
      });
    }

    this.publicOrigin = '';
    this.activeProvider = '';
    this.startedAt = null;
    if (!keepError) {
      this.state = 'stopped';
      this.lastError = '';
    }
    this.stopping = false;
    this._emitChange();
    return this.getStatus();
  }

  async startDownload(tool) {
    const spec = getTunnelDownloadSpec(tool);
    const key = spec.tool;
    const current = this.downloads.get(key);
    if (current && current.state === 'downloading') {
      return { ...current };
    }
    if (this.state === 'running' || this.state === 'starting' || this.state === 'reconnecting') {
      const usingCloudflared = this.activeProvider === 'cloudflare-quick' || this.activeProvider === 'cloudflare-named';
      if ((key === 'cloudflared' && usingCloudflared) || (key === 'ngrok' && this.activeProvider === 'ngrok')) {
        throw new Error(`当前正在使用 ${key} 运行隧道，请先停止隧道后再重新下载`);
      }
    }

    await mkdir(getGembridgeBinDir(), { recursive: true });
    const entry = {
      tool: key,
      state: 'downloading',
      stage: 'downloading',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: null,
      targetPath: spec.targetPath,
      error: '',
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.downloads.set(key, entry);
    this._emitChange();

    const child = this.spawnImpl('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command', WINDOWS_DOWNLOAD_PS_SCRIPT,
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        GB_DL_URL: spec.url,
        GB_DL_TARGET: spec.targetPath,
        GB_DL_ARCHIVE: spec.archive ? '1' : '0',
        GB_DL_ENTRY: spec.entryName,
      },
    });
    this.downloadChildren.set(key, child);

    const errLines = [];
    let outBuffer = '';
    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || this.downloads.get(key) !== entry) return;
      if (line.startsWith('PROGRESS ')) {
        const parts = line.split(/\s+/);
        const downloaded = Number(parts[1]) || 0;
        const total = Number(parts[2]) || 0;
        entry.downloadedBytes = downloaded;
        entry.totalBytes = total;
        entry.percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
        this._emitChange();
      } else if (line.startsWith('STAGE ')) {
        entry.stage = line.slice(6).trim() || entry.stage;
        this._emitChange();
      } else if (line.startsWith('DONE ')) {
        entry.targetPath = line.slice(5).trim() || entry.targetPath;
      }
    };

    child.stdout?.on('data', (chunk) => {
      outBuffer += String(chunk);
      const lines = outBuffer.split(/\r?\n/);
      outBuffer = lines.pop() || '';
      for (const line of lines) handleLine(line);
    });
    child.stderr?.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const clean = line.trim();
        if (clean) {
          errLines.push(clean);
          if (errLines.length > 6) errLines.shift();
        }
      }
    });
    child.once('error', (err) => {
      if (this.downloadChildren.get(key) === child) this.downloadChildren.delete(key);
      if (this.downloads.get(key) !== entry || entry.state !== 'downloading') return;
      entry.state = 'error';
      entry.stage = 'error';
      entry.error = `启动下载失败：${err?.message || '未知错误'}`;
      entry.finishedAt = new Date().toISOString();
      this._emitChange();
    });
    child.once('exit', (code) => {
      if (outBuffer) handleLine(outBuffer);
      if (this.downloadChildren.get(key) === child) this.downloadChildren.delete(key);
      if (this.downloads.get(key) !== entry || entry.state !== 'downloading') return;
      if (code === 0) {
        entry.state = 'done';
        entry.stage = 'done';
        if (entry.totalBytes > 0) entry.downloadedBytes = entry.totalBytes;
        entry.percent = 100;
        entry.error = '';
      } else {
        entry.state = 'error';
        entry.stage = 'error';
        const detail = errLines.slice(-2).join(' | ').slice(0, 240);
        entry.error = detail ? `下载失败：${detail}` : `下载失败（退出码 ${code ?? '未知'}）`;
      }
      entry.finishedAt = new Date().toISOString();
      this._emitChange();
    });

    return { ...entry };
  }

  cancelDownload(tool) {
    const key = tool === 'cloudflare-quick' || tool === 'cloudflare-named' ? 'cloudflared' : String(tool || '').trim().toLowerCase();
    const child = this.downloadChildren.get(key);
    this.downloadChildren.delete(key);
    const entry = this.downloads.get(key);
    if (entry && entry.state === 'downloading') {
      this.downloads.delete(key);
    }
    if (child) killProcessTree(child);
    this._emitChange();
    return { ok: Boolean(child || entry) };
  }

  getDownloadsStatus() {
    const out = {};
    for (const key of ['cloudflared', 'ngrok']) {
      const item = this.downloads.get(key);
      out[key] = item ? { ...item } : null;
    }
    return out;
  }

  getConnectUrl() {
    if (!this.publicOrigin || !this.token) return '';
    return `${this.publicOrigin}/mcp/${this.token}`;
  }

  getLocalUrl() {
    if (!this.localPort || !this.token) return '';
    return `http://127.0.0.1:${this.localPort}/mcp/${this.token}`;
  }

  getStatus() {
    const cfg = this._getEffectiveConfig().nativeTunnel;
    const cloudflaredBin = resolveCloudflaredPath(cfg.cloudflaredPath || '');
    const ngrokBin = resolveNgrokPath(cfg.ngrokPath || '');
    const tailscaleBin = resolveTailscalePath(cfg.tailscalePath || '');
    const publicMcpUrl = this.getConnectUrl();
    return {
      state: this.state,
      provider: cfg.provider || 'cloudflare-quick',
      activeProvider: this.activeProvider,
      providersAvailable: {
        'cloudflare-quick': Boolean(cloudflaredBin),
        'cloudflare-named': Boolean(cloudflaredBin),
        ngrok: Boolean(ngrokBin),
        tailscale: Boolean(tailscaleBin),
      },
      cloudflaredAvailable: Boolean(cloudflaredBin),
      cloudflaredPath: cloudflaredBin || '',
      ngrokAvailable: Boolean(ngrokBin),
      tailscaleAvailable: Boolean(tailscaleBin),
      localPort: this.localPort,
      publicOrigin: this.publicOrigin,
      maskedPublicMcpUrl: maskUrlToken(publicMcpUrl, this.token),
      hasUrl: Boolean(publicMcpUrl),
      startedAt: this.startedAt,
      requestCount: this.requestCount,
      toolCallCount: this.toolCallCount,
      lastRequestAt: this.lastRequestAt,
      lastError: this.lastError,
      autoReconnect: cfg.autoReconnect !== false,
      reconnectAttempt: this.reconnectAttempt,
      maxReconnectAttempts: cfg.maxReconnectAttempts ?? 10,
      nextReconnectAt: this.nextReconnectAt,
      progressiveDiscoveryActive: this.isProgressiveDiscoveryActive(),
      exposedToolCount: this._exposedToolCount(),
      totalEnabledToolCount: this.mcp.listTools({ includeDisabled: false }).length,
      downloads: this.getDownloadsStatus(),
    };
  }

  _exposedToolCount() {
    const all = this.mcp.listTools({ includeDisabled: false });
    if (this.isProgressiveDiscoveryActive(all)) return all.filter((tool) => this._getEffectiveConfig().toolDiscovery.keepBuiltinDirect && tool.serverId === 'workspace').length + this._gatewayTools(true).length;
    return all.length + (this._getEffectiveConfig().asyncTasks.enabled ? this._gatewayTools(false).length : 0);
  }

  async dispose() {
    for (const child of this.downloadChildren.values()) killProcessTree(child);
    this.downloadChildren.clear();
    await this.stop();
  }
}
