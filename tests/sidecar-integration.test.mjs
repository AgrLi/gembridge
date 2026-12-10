import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

async function freePort() {
  const s = createNetServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

function startMockMcpServer() {
  const srv = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); res.end(); return; }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mock-sess-1' });
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock-webcodex', version: '0.1.0' } },
      }));
      return;
    }
    if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: {
          tools: [
            { name: 'read_file', description: '读取文件', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
            { name: 'edit_file', description: '编辑文件', inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
          ],
        },
      }));
      return;
    }
    res.writeHead(404); res.end();
  });
  return srv;
}

test('Sidecar 全链路：静态资源、状态查询、内置工作区、外接 MCP 测试与配置保存及优雅退出', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'gb-sidecar-int-'));
  const mcpSrv = startMockMcpServer();
  mcpSrv.listen(0, '127.0.0.1');
  await once(mcpSrv, 'listening');
  const mcpPort = mcpSrv.address().port;
  const sidecarPort = await freePort();
  const base = `http://127.0.0.1:${sidecarPort}`;

  const child = spawn(process.execPath, [
    '--input-type=module', '-e',
    'await import("./sidecars/gembridge/main.mjs"); process.on("message", () => process.emit("SIGTERM"));',
  ], {
    cwd: root,
    env: {
      ...process.env,
      APPDATA: tempDir,
      ANTIGRAVITY_APP_DATA_DIR: tempDir,
      AGY_GEMBRIDGE_DATA_DIR: join(tempDir, 'cfg'),
      AGY_DEVTOOLS_PORT_FILE: join(tempDir, 'no-port-file'),
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(sidecarPort),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const exited = once(child, 'exit');
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sidecar 启动超时')), 6000).unref()),
    ]);

    for (const [path, status, prefix] of [
      ['/', 200, 'text/html'],
      ['/public/panel.css', 200, 'text/css'],
      ['/public/panel.mjs', 200, 'text/javascript'],
      ['/assets/logo.svg', 200, 'image/svg+xml'],
      ['/absent', 404, 'text/plain'],
    ]) {
      const r = await fetch(base + path);
      assert.equal(r.status, status, path);
      assert.ok((r.headers.get('content-type') || '').startsWith(prefix), path);
      await r.text();
    }

    const state1 = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state1.config.defaultTimeoutMs, 180000);
    assert.equal(state1.config.nativeTunnel.provider, 'cloudflare-quick');
    assert.equal(state1.tunnelStatus.state, 'stopped');

    const conversationOrigin = 'https://localhost:9881';
    const preflight = await fetch(`${base}/api/ensure-conversation`, {
      method: 'OPTIONS',
      headers: {
        Origin: conversationOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,x-gembridge-token',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), conversationOrigin);
    assert.match(preflight.headers.get('access-control-allow-headers') || '', /x-gembridge-token/i);

    const unauthorizedConversation = await fetch(`${base}/api/ensure-conversation`, {
      method: 'POST',
      headers: {
        Origin: conversationOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ projectId: 'test-project' }),
    });
    assert.equal(unauthorizedConversation.status, 403);
    assert.deepEqual(await unauthorizedConversation.json(), { error: 'Forbidden' });

    // 上报 Antigravity 宿主工作区目录，内置工作区的 18 个本地工具应立即就绪
    const wsState = await (await fetch(`${base}/api/workspace/host-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: [tempDir] }),
    })).json();
    assert.equal(wsState.effectiveWorkspaceRoots.length, 1);
    assert.equal(wsState.mcpStatus.totalTools, 18);
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__inspect_local_file' && t.readOnly === true));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__glob' && t.readOnly === true));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__grep' && t.readOnly === true));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__replace' && t.readOnly === false));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__git_log' && t.readOnly === true));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__edit_file' && t.readOnly === false));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__move_file' && t.readOnly === false));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__delete_file' && t.readOnly === false));
    assert.ok(wsState.tools.some(t => t.qualifiedName === 'workspace__gb_delegate' && t.readOnly === false));

    const disabledCommandTools = await (await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ builtinWorkspace: { allowRunCommand: false } }),
    })).json();
    assert.equal(disabledCommandTools.mcpStatus.totalTools, 13);
    assert.ok(!disabledCommandTools.tools.some(t => t.qualifiedName === 'workspace__gb_delegate'));
    const enabledCommandTools = await (await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ builtinWorkspace: { allowRunCommand: true } }),
    })).json();
    assert.equal(enabledCommandTools.mcpStatus.totalTools, 18);
    assert.ok(enabledCommandTools.tools.some(t => t.qualifiedName === 'workspace__gb_delegate'));

    // 切换到无工作区对话时，不应再错误回退到上一个项目的 lastHostRoots
    const emptyWsState = await (await fetch(`${base}/api/workspace/host-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: [] }),
    })).json();
    assert.equal(emptyWsState.hostWorkspaceRoots.length, 0);
    assert.equal(emptyWsState.effectiveWorkspaceRoots.length, 0);

    // 切回原项目工作区，18 个工具立即恢复
    const backWsState = await (await fetch(`${base}/api/workspace/host-roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: [tempDir] }),
    })).json();
    assert.equal(backWsState.effectiveWorkspaceRoots.length, 1);
    assert.equal(backWsState.mcpStatus.totalTools, 18);

    const testRes = await (await fetch(`${base}/api/mcp/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        server: { id: 'webcodex', name: 'WebCodex', transport: 'streamable-http', url: `http://127.0.0.1:${mcpPort}/mcp` },
      }),
    })).json();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.tools.length, 2);

    const added = await (await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        servers: [{
          id: 'ext_http',
          name: '外接 HTTP MCP',
          transport: 'streamable-http',
          url: `http://127.0.0.1:${mcpPort}/mcp`,
          headers: { Authorization: 'Bearer secret-token-9999' },
        }],
      }),
    })).json();
    assert.equal(added.mcpStatus.totalTools, 20);
    assert.equal(added.tools.length, 20);
    assert.equal(added.tools.find(t => t.qualifiedName === 'ext_http__read_file')?.readOnly, true);
    assert.equal(added.tools.find(t => t.qualifiedName === 'ext_http__edit_file')?.readOnly, false);
    // 确认敏感 Authorization 已脱敏
    assert.ok(!JSON.stringify(added.config).includes('secret-token-9999'));

    const saved = await (await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultTimeoutMs: 120000,
        maxOutputChars: 24000,
        outboundRedaction: { enabled: false },
        asyncTasks: { enabled: true, autoAsyncAfterMs: 10000 },
        toolDiscovery: { mode: 'progressive', autoThreshold: 18, keepBuiltinDirect: false },
        nativeTunnel: { autoReconnect: false, maxReconnectAttempts: 0 },
      }),
    })).json();
    assert.equal(saved.config.defaultTimeoutMs, 120000);
    assert.equal(saved.config.maxOutputChars, 24000);
    assert.equal(saved.config.outboundRedaction.enabled, false);
    assert.equal(saved.config.asyncTasks.autoAsyncAfterMs, 10000);
    assert.deepEqual(saved.config.toolDiscovery, { mode: 'progressive', autoThreshold: 18, keepBuiltinDirect: false });
    assert.equal(saved.config.nativeTunnel.autoReconnect, false);
    assert.equal(saved.config.nativeTunnel.maxReconnectAttempts, 0);
    assert.ok(Array.isArray(saved.tasks));
    assert.equal(saved.tunnelStatus.progressiveDiscoveryActive, true);
    assert.equal(saved.tunnelStatus.totalEnabledToolCount, 20);
    const cancelTask = await (await fetch(`${base}/api/mcp/task/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: 'not-a-task' }),
    })).json();
    assert.deepEqual(cancelTask, { ok: false });

    // 按需下载路由校验：非法工具返回 400，取消路由可正常响应
    const badDownload = await fetch(`${base}/api/tunnel/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'tailscale' }),
    });
    assert.equal(badDownload.status, 400);
    assert.match((await badDownload.json()).error, /仅支持一键下载/);

    const cancelDownload = await fetch(`${base}/api/tunnel/download/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'ngrok' }),
    });
    assert.equal(cancelDownload.status, 200);
    assert.deepEqual((await cancelDownload.json()).tunnelStatus.downloads, { cloudflared: null, ngrok: null });

    child.send('shutdown');
    const [code] = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sidecar 退出超时')), 5000).unref()),
    ]);
    assert.equal(code, 0);
  } finally {
    if (child.exitCode === null) { child.kill(); await exited.catch(() => {}); }
    await new Promise((r) => mcpSrv.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('ensure-conversation 在 localhost 解析到 IPv6 且设置 HTTP_PROXY 时仍调用 IPv4 ConversationService', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'gb-sidecar-conversation-'));
  const conversationRequests = [];
  const proxyRequests = [];
  const conversationSrv = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    conversationRequests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversation: { id: 'ipv4-conversation-id' } }));
  });
  const proxySrv = createServer((req, res) => {
    proxyRequests.push(req.url);
    res.writeHead(502);
    res.end('proxy should not be used');
  });
  conversationSrv.listen(0, '127.0.0.1');
  proxySrv.listen(0, '127.0.0.1');
  await Promise.all([once(conversationSrv, 'listening'), once(proxySrv, 'listening')]);
  const conversationPort = conversationSrv.address().port;
  const proxyPort = proxySrv.address().port;
  const sidecarPort = await freePort();
  const base = `http://127.0.0.1:${sidecarPort}`;
  const internalToken = '41'.repeat(16);
  const preloadSource = [
    "import crypto from 'node:crypto';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'crypto.randomBytes = size => Buffer.alloc(size, 0x41);',
    'syncBuiltinESMExports();',
  ].join('');
  const preloadUrl = `data:text/javascript,${encodeURIComponent(preloadSource)}`;
  const child = spawn(process.execPath, [
    '--import', preloadUrl,
    '--input-type=module', '-e',
    'await import("./sidecars/gembridge/main.mjs"); process.on("message", () => process.emit("SIGTERM"));',
  ], {
    cwd: root,
    env: {
      ...process.env,
      APPDATA: tempDir,
      ANTIGRAVITY_APP_DATA_DIR: tempDir,
      AGY_GEMBRIDGE_DATA_DIR: join(tempDir, 'cfg'),
      AGY_DEVTOOLS_PORT_FILE: join(tempDir, 'no-port-file'),
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(sidecarPort),
      ANTIGRAVITY_LS_ADDRESS: `localhost:${conversationPort}`,
      ANTIGRAVITY_CSRF_TOKEN: 'integration-test-csrf',
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const exited = once(child, 'exit');
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sidecar 启动超时')), 6000).unref()),
    ]);

    const response = await fetch(`${base}/api/ensure-conversation`, {
      method: 'POST',
      headers: {
        Origin: 'https://localhost:9881',
        'Content-Type': 'application/json',
        'x-gembridge-token': internalToken,
      },
      body: JSON.stringify({ projectId: 'ipv4-test-project' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id: 'ipv4-conversation-id' });
    assert.equal(conversationRequests.length, 1);
    assert.equal(conversationRequests[0].method, 'POST');
    assert.equal(conversationRequests[0].url, '/product.v1.ConversationService/CreateConversation');
    assert.equal(conversationRequests[0].headers['connect-protocol-version'], '1');
    assert.equal(conversationRequests[0].headers['x-antigravity-csrf-token'], 'integration-test-csrf');
    assert.deepEqual(conversationRequests[0].body, {
      title: 'GemBridge',
      tags: ['gembridge'],
      projectId: 'ipv4-test-project',
    });
    assert.deepEqual(proxyRequests, []);

    child.send('shutdown');
    const [code] = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sidecar 退出超时')), 5000).unref()),
    ]);
    assert.equal(code, 0);
  } finally {
    if (child.exitCode === null) { child.kill(); await exited.catch(() => {}); }
    for (const srv of [conversationSrv, proxySrv]) {
      srv.closeAllConnections();
      await new Promise(resolve => srv.close(resolve));
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Sidecar /api/shortcuts 可检测并可逆切换 Antigravity 快捷方式调试参数', { skip: process.platform !== 'win32' }, async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'gb-sidecar-shortcut-'));
  const lnkPath = join(tempDir, 'Antigravity.lnk');
  const sidecarPort = await freePort();
  const base = `http://127.0.0.1:${sidecarPort}`;

  const createLnk = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:GB_TEST_LNK); $s.TargetPath="C:\\Users\\Demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"; $s.Arguments="--foo"; $s.Save()',
  ], { env: { ...process.env, GB_TEST_LNK: lnkPath }, stdio: 'ignore', windowsHide: true });
  const [createCode] = await once(createLnk, 'exit');
  assert.equal(createCode, 0);

  const child = spawn(process.execPath, [
    '--input-type=module', '-e',
    'await import("./sidecars/gembridge/main.mjs"); process.on("message", () => process.emit("SIGTERM"));',
  ], {
    cwd: root,
    env: {
      ...process.env,
      APPDATA: tempDir,
      ANTIGRAVITY_APP_DATA_DIR: tempDir,
      AGY_GEMBRIDGE_DATA_DIR: join(tempDir, 'cfg'),
      AGY_DEVTOOLS_PORT_FILE: join(tempDir, 'no-port-file'),
      AGY_GEMBRIDGE_SHORTCUT_DIRS: tempDir,
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(sidecarPort),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });

  const exited = once(child, 'exit');
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sidecar 启动超时')), 6000).unref()),
    ]);

    const initial = await (await fetch(`${base}/api/shortcuts`)).json();
    assert.equal(initial.supported, true);
    assert.equal(initial.items.length, 1);
    assert.equal(initial.allEnabled, false);

    const enabledRes = await (await fetch(`${base}/api/shortcuts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })).json();
    assert.equal(enabledRes.allEnabled, true);
    assert.equal(enabledRes.updated, 1);

    const disabledRes = await (await fetch(`${base}/api/shortcuts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })).json();
    assert.equal(disabledRes.allEnabled, false);
    assert.equal(disabledRes.updated, 1);

    const checkArgs = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject WScript.Shell).CreateShortcut($env:GB_TEST_LNK).Arguments',
    ], { env: { ...process.env, GB_TEST_LNK: lnkPath }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let out = '';
    checkArgs.stdout.setEncoding('utf8');
    checkArgs.stdout.on('data', chunk => { out += chunk; });
    await once(checkArgs, 'exit');
    assert.equal(out.trim(), '--foo');

    child.send('shutdown');
    const [code] = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Sidecar 退出超时')), 5000).unref()),
    ]);
    assert.equal(code, 0);
  } finally {
    if (child.exitCode === null) { child.kill(); await exited.catch(() => {}); }
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});
