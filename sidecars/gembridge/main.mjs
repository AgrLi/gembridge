import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { startTitlebar } from '../../titlebar.mjs';
import { ConfigStore } from '../../lib/config-store.mjs';
import { McpManager } from '../../lib/mcp-client.mjs';
import { BuiltinWorkspaceServer, uriToLocalPath } from '../../lib/builtin-workspace.mjs';
import { NativeMcpTunnel, generateTunnelToken } from '../../lib/mcp-server.mjs';

const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
const sidecarDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(sidecarDir, '../..');
const internalToken = randomBytes(16).toString('hex');
const sidecarStartedAt = Date.now();

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('缺少有效的 ANTIGRAVITY_SIDECAR_WEB_PORT');
}

const store = new ConfigStore();
let cachedConfig = await store.read();
const builtinWorkspace = new BuiltinWorkspaceServer();
const mcp = new McpManager({ store, builtinServer: builtinWorkspace });
const nativeTunnel = new NativeMcpTunnel({
  mcp,
  getConfig: () => cachedConfig,
});

async function ensureTunnelToken() {
  let token = cachedConfig.nativeTunnel?.token || '';
  if (!token) {
    token = generateTunnelToken();
    await store.save({ nativeTunnel: { token } });
    cachedConfig = await store.read();
  }
  nativeTunnel.setToken(token);
  return token;
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>GemBridge</title>
  <link rel="stylesheet" href="public/panel.css">
</head>
<body>
  <main id="app"></main>
  <script src="preload.js"></script>
  <script defer src="public/panel.mjs"></script>
</body>
</html>`;

async function callConversationService(method, body) {
  const addr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !csrf) throw new Error('缺少语言服务连接环境变量');
  const url = new URL(/^https?:\/\//i.test(addr) ? addr : `http://${addr}`);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/product.v1.ConversationService/${method}`;
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const hosts = url.hostname.toLowerCase() === 'localhost' ? ['127.0.0.1', url.hostname] : [url.hostname];
  const payload = JSON.stringify(body);
  let response;
  for (let i = 0; i < hosts.length; i++) {
    try {
      response = await new Promise((resolve, reject) => {
        const req = request(url, {
          hostname: hosts[i],
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
            'Content-Length': Buffer.byteLength(payload),
          },
          signal: AbortSignal.timeout(10000),
        }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
          res.on('error', reject);
        });
        req.on('error', reject);
        req.end(payload);
      });
      break;
    } catch (err) {
      if (err?.code !== 'ECONNREFUSED' || i === hosts.length - 1) throw err;
    }
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`ConversationService.${method} HTTP ${response.status}`);
  }
  return JSON.parse(response.body);
}

async function createGeminiConversation(projectId) {
  const scope = projectId ? { projectId } : {};
  const created = await callConversationService('CreateConversation', {
    title: 'GemBridge',
    tags: ['gembridge'],
    ...scope
  });
  const id = created?.conversation?.id;
  if (!id) throw new Error('未返回新会话 ID');
  return id;
}

function send(res, status, value, headers = {}) {
  const body = Buffer.isBuffer(value) || typeof value === 'string' ? value : JSON.stringify(value);
  const defaultType = Buffer.isBuffer(value) || typeof value === 'string'
    ? {}
    : { 'Content-Type': 'application/json; charset=utf-8' };
  res.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...defaultType, ...headers });
  res.end(body);
}

async function readJsonBody(req, max = 512 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > max) throw Object.assign(new Error('请求内容过大'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { throw Object.assign(new Error('请求 JSON 格式无效'), { status: 400 }); }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  return !origin ||
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    new RegExp(`^plugin://[a-z0-9][a-z0-9._-]*-${port}$`, 'i').test(origin);
}

const WINDOWS_SHORTCUT_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$action = $env:GB_SC_ACTION',
  '$custom = $env:GB_SC_DIRS',
  '$targets = @()',
  'if ($custom) {',
  '  foreach ($part in ($custom -split ";")) {',
  '    $trimmed = $part.Trim()',
  '    if ($trimmed) { $targets += [PSCustomObject]@{ location = "自定义目录"; dir = $trimmed } }',
  '  }',
  '} else {',
  '  $targets += [PSCustomObject]@{ location = "桌面"; dir = [Environment]::GetFolderPath("Desktop") }',
  '  $targets += [PSCustomObject]@{ location = "开始菜单"; dir = (Join-Path $env:APPDATA "Microsoft\\Windows\\Start Menu\\Programs") }',
  '}',
  '$shell = New-Object -ComObject WScript.Shell',
  '$seen = @{}',
  '$items = @()',
  '$updated = 0',
  '$failed = @()',
  'foreach ($entry in $targets) {',
  '  if (!$entry.dir -or !(Test-Path -LiteralPath $entry.dir -PathType Container)) { continue }',
  '  Get-ChildItem -LiteralPath $entry.dir -Recurse -Filter "*.lnk" -ErrorAction SilentlyContinue | ForEach-Object {',
  '    $key = $_.FullName.ToLowerInvariant()',
  '    if ($seen.ContainsKey($key)) { return }',
  '    try {',
  '      $sc = $shell.CreateShortcut($_.FullName)',
  '      if ($sc.TargetPath -notmatch "(?i)(^|[\\\\/])Antigravity\\.exe$") { return }',
  '      $seen[$key] = $true',
  '      $argsText = [string]$sc.Arguments',
  '      $hasFlag = $argsText -match "(?i)(^|\\s)--remote-debugging-port(=\\S+)?(\\s|$)"',
  '      if ($action -eq "enable" -and !$hasFlag) {',
  '        $nextArgs = if ([string]::IsNullOrWhiteSpace($argsText)) { "--remote-debugging-port=0" } else { ($argsText.Trim() + " --remote-debugging-port=0") }',
  '        $sc.Arguments = $nextArgs',
  '        $sc.Save()',
  '        $hasFlag = $true',
  '        $updated++',
  '      } elseif ($action -eq "disable" -and $hasFlag) {',
  '        $nextArgs = [regex]::Replace($argsText, "(?i)(?:^|\\s)--remote-debugging-port(?:=\\S+)?(?=\\s|$)", " ").Trim()',
  '        $nextArgs = [regex]::Replace($nextArgs, "\\s{2,}", " ")',
  '        $sc.Arguments = $nextArgs',
  '        $sc.Save()',
  '        $hasFlag = $false',
  '        $updated++',
  '      }',
  '      $items += [PSCustomObject]@{ location = $entry.location; name = $_.Name; path = $_.FullName; enabled = [bool]$hasFlag }',
  '    } catch {',
  '      $failed += $_.FullName',
  '    }',
  '  }',
  '}',
  '$allEnabled = ($items.Count -gt 0) -and (($items | Where-Object { -not $_.enabled }).Count -eq 0)',
  '$anyEnabled = (($items | Where-Object { $_.enabled }).Count -gt 0)',
  '[PSCustomObject]@{ supported = $true; items = @($items); updated = $updated; failed = @($failed); allEnabled = [bool]$allEnabled; anyEnabled = [bool]$anyEnabled } | ConvertTo-Json -Depth 4 -Compress',
].join('\n');

async function manageAntigravityShortcuts(action = 'status') {
  if (process.platform !== 'win32') {
    return { supported: false, items: [], updated: 0, failed: [], allEnabled: false, anyEnabled: false };
  }
  const safeAction = ['status', 'enable', 'disable'].includes(action) ? action : 'status';
  return await new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SHORTCUT_PS_SCRIPT],
      {
        env: {
          ...process.env,
          GB_SC_ACTION: safeAction,
          GB_SC_DIRS: process.env.AGY_GEMBRIDGE_SHORTCUT_DIRS || '',
        },
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 512 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          return rejectPromise(new Error(`快捷方式操作失败：${String(stderr || error.message || '').trim()}`));
        }
        const raw = String(stdout || '').trim();
        try {
          const parsed = JSON.parse(raw || '{}');
          const items = Array.isArray(parsed.items) ? parsed.items : (parsed.items ? [parsed.items] : []);
          const failed = Array.isArray(parsed.failed) ? parsed.failed : (parsed.failed ? [parsed.failed] : []);
          resolvePromise({
            supported: parsed.supported !== false,
            items,
            updated: Number(parsed.updated) || 0,
            failed,
            allEnabled: Boolean(parsed.allEnabled),
            anyEnabled: Boolean(parsed.anyEnabled),
          });
        } catch {
          rejectPromise(new Error('快捷方式状态解析失败'));
        }
      },
    );
  });
}

async function syncAfterConfigChange() {
  cachedConfig = await store.read();
  await mcp.syncFromConfig(cachedConfig);
}

async function buildState() {
  const config = await store.getPublic();
  const mcpStatus = mcp.getStatus();
  const tools = mcp.listTools({ includeDisabled: true });
  return {
    config,
    tunnelStatus: nativeTunnel.getStatus(),
    mcpStatus: { ...mcpStatus, totalTools: tools.filter(t => !t.disabled).length },
    hostWorkspaceRoots: mcp.hostWorkspaceRoots,
    effectiveWorkspaceRoots: mcp.getEffectiveWorkspaceRoots(),
    tools,
    tasks: mcp.listTasks(),
    logs: mcp.getLogs(),
  };
}

const server = createServer(async (req, res) => {
  const requestPath = (req.url || '/').split('?', 1)[0];
  const pathname = requestPath.replace(/^\/sidecar\/[^/]+(?=\/|$)/, '') || '/';
  const origin = req.headers.origin || '';
  const localOrigin = /^https:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin);

  try {
    // 兼容现有 Hub 标题栏脚本创建专用会话的接口
    if (pathname === '/api/ensure-conversation') {
      const cors = localOrigin ? {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, x-gembridge-token',
        'Vary': 'Origin'
      } : {};
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { ...cors, Allow: 'POST, OPTIONS' });
        res.end('Method Not Allowed');
        return;
      }
      if (!localOrigin || req.headers['x-gembridge-token'] !== internalToken) {
        send(res, 403, { error: 'Forbidden' }, cors);
        return;
      }
      try {
        const payload = await readJsonBody(req, 64 * 1024);
        const projectId = typeof payload.projectId === 'string' && payload.projectId.trim() ? payload.projectId.trim() : '';
        const id = await createGeminiConversation(projectId);
        send(res, 200, { id }, cors);
      } catch (err) {
        console.error('[sidecar] ensure-conversation error:', err?.message || err);
        send(res, 500, { error: err?.message || '创建会话失败' }, cors);
      }
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!sameOrigin(req)) return send(res, 403, { error: '请求来源无效' });
      if (req.method === 'GET' && pathname === '/api/state') {
        return send(res, 200, await buildState());
      }
      if (req.method === 'GET' && pathname === '/api/shortcuts') {
        return send(res, 200, await manageAntigravityShortcuts('status'));
      }
      if (req.method !== 'POST') {
        return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET, POST' });
      }
      const body = await readJsonBody(req);
      if (pathname === '/api/shortcuts') {
        if (typeof body?.enabled !== 'boolean') {
          return send(res, 400, { error: 'enabled 必须是布尔值' });
        }
        const result = await manageAntigravityShortcuts(body.enabled ? 'enable' : 'disable');
        return send(res, 200, result);
      }
      if (pathname === '/api/workspace/host-roots') {
        const uris = Array.isArray(body?.uris) ? body.uris : [];
        const paths = uris.map(uriToLocalPath).filter(Boolean);
        mcp.setHostWorkspaceRoots(paths);
        if (paths.length && JSON.stringify(paths) !== JSON.stringify(cachedConfig.builtinWorkspace?.lastHostRoots || [])) {
          await store.save({ builtinWorkspace: { lastHostRoots: paths } }).catch(() => {});
          cachedConfig = await store.read();
        }
        return send(res, 200, await buildState());
      }
      if (pathname === '/api/config') {
        const saved = await store.save(body);
        if (body?.nativeTunnel !== undefined) nativeTunnel.clearError();
        await syncAfterConfigChange();
        return send(res, 200, { config: saved, ...(await buildState()) });
      }
      if (pathname === '/api/mcp/import') {
        await store.importMcpServers(body?.rawJson ?? body);
        await syncAfterConfigChange();
        return send(res, 200, await buildState());
      }
      if (pathname === '/api/mcp/refresh') {
        cachedConfig = await store.read();
        if (body?.serverId) await mcp.refreshServer(String(body.serverId));
        else await mcp.refreshAll();
        return send(res, 200, await buildState());
      }
      if (pathname === '/api/mcp/test') {
        const candidate = body?.server || body;
        // 复用已保存的脱敏凭证（若用户测试的是已保存服务且未重新输入敏感字段）
        const preview = await store.preview({ servers: [candidate] });
        const resolvedServer = preview.servers[0];
        return send(res, 200, await mcp.testServer(resolvedServer));
      }
      if (pathname === '/api/mcp/cancel') {
        return send(res, 200, mcp.cancelCall(String(body?.callId || '')));
      }
      if (pathname === '/api/mcp/task/cancel') {
        return send(res, 200, mcp.cancelTask(String(body?.taskId || '')));
      }
      if (pathname === '/api/tunnel/start') {
        const token = await ensureTunnelToken();
        await nativeTunnel.start({ token });
        return send(res, 200, await buildState());
      }
      if (pathname === '/api/tunnel/stop') {
        await nativeTunnel.stop();
        return send(res, 200, await buildState());
      }
      if (pathname === '/api/tunnel/rotate-token') {
        const token = generateTunnelToken();
        await store.save({ nativeTunnel: { token } });
        cachedConfig = await store.read();
        nativeTunnel.setToken(token);
        return send(res, 200, await buildState());
      }
      if (pathname === '/api/tunnel/connect-url') {
        const url = nativeTunnel.getConnectUrl();
        if (!url) return send(res, 400, { error: '原生 MCP 隧道尚未运行，请先启动隧道' });
        return send(res, 200, { url });
      }
      if (pathname === '/api/tunnel/download') {
        const download = await nativeTunnel.startDownload(body?.tool);
        return send(res, 200, { download, ...(await buildState()) });
      }
      if (pathname === '/api/tunnel/download/cancel') {
        nativeTunnel.cancelDownload(body?.tool);
        return send(res, 200, await buildState());
      }
      return send(res, 404, { error: 'Not Found' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    if (pathname === '/assets/logo.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
      try {
        res.end(await readFile(join(rootDir, 'assets/logo.svg')));
      } catch {
        res.end('');
      }
      return;
    }

    if (pathname === '/preload.js') {
      const candidates = [
        process.env.ANTIGRAVITY_APP_DATA_DIR && join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
        join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
      ].filter(Boolean);
      for (const path of candidates) {
        try {
          const preload = await readFile(path);
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(preload);
          return;
        } catch {}
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Sidecar preload not found');
      return;
    }

    if (pathname === '/public/panel.css') {
      const css = await readFile(join(sidecarDir, 'public/panel.css'));
      return send(res, 200, css, { 'Content-Type': 'text/css; charset=utf-8' });
    }

    if (pathname === '/public/panel.mjs') {
      const js = await readFile(join(sidecarDir, 'public/panel.mjs'));
      return send(res, 200, js, { 'Content-Type': 'text/javascript; charset=utf-8' });
    }

    if (pathname !== '/') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    send(res, 200, html, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'",
      'Referrer-Policy': 'no-referrer',
    });
  } catch (error) {
    if (res.headersSent) return res.destroy();
    send(res, Number(error.status) || 400, { error: String(error?.message || '请求失败').slice(0, 240) });
  }
});

let stopTitlebar;
let parentWatchTimer;
let shuttingDown = false;

server.listen(port, '127.0.0.1', async () => {
  console.log(`[sidecar] listening on 127.0.0.1:${port}`);
  stopTitlebar = startTitlebar({ port, token: internalToken, startedAt: sidecarStartedAt });
  const parentPid = process.ppid;
  const watchMs = Math.max(500, Number(process.env.ANTIGRAVITY_PARENT_WATCH_MS) || 5000);
  if (parentPid > 1 && process.env.ANTIGRAVITY_DISABLE_PARENT_WATCHDOG !== '1') {
    parentWatchTimer = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (err) {
        if (err?.code === 'ESRCH') {
          console.log(`[sidecar] parent process ${parentPid} exited, shutting down`);
          void shutdown();
        }
      }
    }, watchMs);
    parentWatchTimer.unref();
  }
  try {
    await mcp.syncFromConfig(cachedConfig);
    await ensureTunnelToken().catch(() => {});
    if (cachedConfig.nativeTunnel?.autoStart) {
      nativeTunnel.start().catch((err) => {
        console.error('[sidecar] native tunnel autostart error:', err?.message || err);
      });
    }
  } catch (err) {
    console.error('[sidecar] init error:', err?.message || err);
  }
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(parentWatchTimer);
  parentWatchTimer = null;
  stopTitlebar?.();
  await Promise.allSettled([nativeTunnel.dispose(), mcp.dispose()]);
  server.close(() => process.exit(0));
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 2500).unref();
}

for (const signal of ['SIGINT', 'SIGTERM', 'disconnect']) {
  process.on(signal, () => void shutdown());
}
