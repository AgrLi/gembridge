import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuiltinWorkspaceServer } from '../lib/builtin-workspace.mjs';
import { McpManager } from '../lib/mcp-client.mjs';
import { NativeMcpTunnel, generateTunnelToken, getTunnelDownloadSpec, maskUrlToken } from '../lib/mcp-server.mjs';
import { ConfigStore } from '../lib/config-store.mjs';

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.pid = 0;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  return child;
}

test('NativeMcpTunnel 完整支持 Streamable HTTP MCP 协议、密钥路径隔离与密钥轮换', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agb-mcp-server-'));
  const builtin = new BuiltinWorkspaceServer({ roots: [dir] });
  const mcp = new McpManager({ builtinServer: builtin });
  const tunnel = new NativeMcpTunnel({ mcp });
  try {
    await writeFile(join(dir, 'hello.txt'), 'world\n', 'utf8');
    const token = generateTunnelToken();
    const port = await tunnel.ensureLocalServer(token);
    const base = `http://127.0.0.1:${port}`;
    const endpoint = `${base}/mcp/${token}`;

    // 未授权路径与 OAuth 探测路径均返回 404（不触发 401）
    for (const badPath of ['/', '/mcp', '/mcp/wrong-token', '/.well-known/oauth-protected-resource']) {
      const res = await fetch(`${base}${badPath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(res.status, 404, `路径 ${badPath} 应返回 404`);
    }

    // OPTIONS 预检与 GET 405
    const optRes = await fetch(endpoint, { method: 'OPTIONS', headers: { origin: 'https://gemini.google.com' } });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get('access-control-allow-origin'), 'https://gemini.google.com');

    const getRes = await fetch(endpoint, { method: 'GET' });
    assert.equal(getRes.status, 405);

    // initialize
    const initRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);
    const initJson = await initRes.json();
    assert.equal(initJson.result.protocolVersion, '2025-03-26');
    assert.equal(initJson.result.serverInfo.name, 'gembridge');

    // notifications/initialized 返回 202
    const notifRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // tools/list 返回内置工作区工具
    const listRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = await listRes.json();
    assert.ok(Array.isArray(listJson.result.tools));
    assert.ok(listJson.result.tools.some((t) => t.name === 'workspace__list_files'));

    // tools/call 真实执行工作区 list_files
    const callRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'workspace__list_files', arguments: { path: '.' } },
      }),
    });
    const callJson = await callRes.json();
    assert.equal(callJson.result.isError, false);
    assert.match(callJson.result.content[0].text, /hello\.txt/);

    // 兼容查询参数方式 /mcp?token=...
    const qRes = await fetch(`${base}/mcp?token=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    });
    assert.equal(qRes.status, 200);
    assert.deepEqual((await qRes.json()).result, {});

    // 密钥轮换后旧链接立刻返回 404，新链接可用
    const nextToken = generateTunnelToken();
    tunnel.setToken(nextToken);
    const oldRes = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
    });
    assert.equal(oldRes.status, 404);
    const newRes = await fetch(`${base}/mcp/${nextToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
    });
    assert.equal(newRes.status, 200);

    // DELETE 销毁 session
    const delRes = await fetch(`${base}/mcp/${nextToken}`, { method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId } });
    assert.equal(delRes.status, 204);
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('NativeMcpTunnel 支持 Cloudflare 快捷隧道及 429 友好提示', async () => {
  const mcp = new McpManager();
  const fakeBin = process.execPath;
  const fakeSpawn = () => {
    const child = makeFakeChild();
    setTimeout(() => {
      child.stderr.emit('data', Buffer.from('2026-12-09 INF |  https://alpha-demo-1234.trycloudflare.com  |\n'));
    }, 15);
    return child;
  };
  const tunnel = new NativeMcpTunnel({ mcp, spawnImpl: fakeSpawn });
  try {
    const token = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const status = await tunnel.start({ token, cloudflaredPath: fakeBin, provider: 'cloudflare-quick' });
    assert.equal(status.state, 'running');
    assert.equal(status.activeProvider, 'cloudflare-quick');
    assert.equal(status.publicOrigin, 'https://alpha-demo-1234.trycloudflare.com');
    assert.equal(tunnel.getConnectUrl(), `https://alpha-demo-1234.trycloudflare.com/mcp/${token}`);
    assert.equal(status.maskedPublicMcpUrl, maskUrlToken(tunnel.getConnectUrl(), token));
    assert.ok(!status.maskedPublicMcpUrl.includes(token));
    await tunnel.stop();
    assert.equal(tunnel.getStatus().state, 'stopped');
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
  }

  const rateLimited = new NativeMcpTunnel({
    mcp,
    spawnImpl: () => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.stderr.emit('data', Buffer.from('quick tunnel provisioning failed with status 429\n'));
        child.exitCode = 1;
        child.emit('exit', 1, null);
      }, 15);
      return child;
    },
  });
  await assert.rejects(
    rateLimited.start({ token: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', cloudflaredPath: fakeBin, provider: 'cloudflare-quick' }),
    /429 限流/,
  );
  assert.equal(rateLimited.getStatus().state, 'error');
  rateLimited.clearError();
  assert.equal(rateLimited.getStatus().state, 'stopped');
  assert.equal(rateLimited.getStatus().lastError, '');
  await rateLimited.dispose();
});

test('NativeMcpTunnel 支持 Cloudflare 命名隧道（固定端口、自定义公网域名与凭证脱敏）', async () => {
  const mcp = new McpManager();
  const fakeBin = process.execPath;
  const seenArgs = [];
  const cfToken = 'cf-secret-tunnel-token-99998888';
  const tunnel = new NativeMcpTunnel({
    mcp,
    getConfig: () => ({
      nativeTunnel: {
        provider: 'cloudflare-named',
        localPort: 18912,
        cloudflareTunnelToken: cfToken,
        cloudflarePublicUrl: 'https://mcp.example.com',
      },
    }),
    spawnImpl: (_bin, args) => {
      seenArgs.push(...args);
      const child = makeFakeChild();
      setTimeout(() => {
        child.stderr.emit('data', Buffer.from('2026-12-09 INF Registered tunnel connection connIndex=0\n'));
      }, 15);
      return child;
    },
  });
  try {
    const token = 'c1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const status = await tunnel.start({ token, cloudflaredPath: fakeBin, provider: 'cloudflare-named' });
    assert.equal(status.state, 'running');
    assert.equal(status.activeProvider, 'cloudflare-named');
    assert.equal(status.localPort, 18912);
    assert.equal(status.publicOrigin, 'https://mcp.example.com');
    assert.equal(tunnel.getConnectUrl(), `https://mcp.example.com/mcp/${token}`);
    assert.ok(seenArgs.includes('run') && seenArgs.includes('--token'));
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
  }
});

test('NativeMcpTunnel 支持 ngrok（环境变量传 Authtoken + 可选固定静态域名）', async () => {
  const mcp = new McpManager();
  const fakeBin = process.execPath;
  let capturedEnv = null;
  let capturedArgs = null;
  const ngrokSecret = 'ngrok-secret-auth-123456';
  const tunnel = new NativeMcpTunnel({
    mcp,
    getConfig: () => ({
      nativeTunnel: {
        provider: 'ngrok',
        ngrokAuthToken: ngrokSecret,
        ngrokDomain: 'my-mcp.ngrok-free.app',
      },
    }),
    spawnImpl: (_bin, args, opts) => {
      capturedArgs = args;
      capturedEnv = opts?.env || {};
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from('{"lvl":"info","msg":"started tunnel","url":"https://my-mcp.ngrok-free.app"}\n'));
      }, 15);
      return child;
    },
  });
  try {
    const token = 'd1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const status = await tunnel.start({ token, ngrokPath: fakeBin, provider: 'ngrok' });
    assert.equal(status.state, 'running');
    assert.equal(status.activeProvider, 'ngrok');
    assert.equal(status.publicOrigin, 'https://my-mcp.ngrok-free.app');
    assert.equal(capturedEnv.NGROK_AUTHTOKEN, ngrokSecret);
    assert.ok(!capturedArgs.includes(ngrokSecret));
    assert.ok(capturedArgs.includes('--domain') && capturedArgs.includes('my-mcp.ngrok-free.app'));
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
  }
});

test('NativeMcpTunnel 支持 Tailscale Funnel（读取固定 ts.net 域名与停止清理）', async () => {
  const mcp = new McpManager();
  const fakeBin = process.execPath;
  const execCalls = [];
  const tunnel = new NativeMcpTunnel({
    mcp,
    getConfig: () => ({ nativeTunnel: { provider: 'tailscale', tailscalePath: fakeBin } }),
    execFileImpl: (_bin, args, _opts, cb) => {
      execCalls.push(args);
      if (args[0] === 'status') {
        cb(null, JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-pc.tailnet-abc.ts.net.' } }));
      } else {
        cb(null, '');
      }
    },
    spawnImpl: () => {
      const child = makeFakeChild();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from('Available on the internet:\nhttps://my-pc.tailnet-abc.ts.net/\n'));
      }, 15);
      return child;
    },
  });
  try {
    const token = 'e1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
    const status = await tunnel.start({ token, tailscalePath: fakeBin, provider: 'tailscale' });
    assert.equal(status.state, 'running');
    assert.equal(status.activeProvider, 'tailscale');
    assert.equal(status.publicOrigin, 'https://my-pc.tailnet-abc.ts.net');
    assert.equal(tunnel.getConnectUrl(), `https://my-pc.tailnet-abc.ts.net/mcp/${token}`);
    await tunnel.stop();
    assert.ok(execCalls.some((a) => a[0] === 'funnel' && a.includes('off')));
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
  }
});

test('ConfigStore 正确保存、脱敏与清空 nativeTunnel 敏感令牌', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agb-cfg-tunnel-'));
  try {
    const store = new ConfigStore(dir);
    const token = generateTunnelToken();
    const cfToken = 'cf-named-secret-token-abcdef123456';
    const ngToken = 'ng-auth-secret-token-xyz7890';
    const pub = await store.save({
      nativeTunnel: {
        autoStart: true,
        provider: 'cloudflare-named',
        localPort: 8765,
        cloudflarePublicUrl: 'https://mcp.example.com/subpath',
        cloudflareTunnelToken: cfToken,
        ngrokAuthToken: ngToken,
        token,
      },
    });
    assert.equal(pub.nativeTunnel.autoStart, true);
    assert.equal(pub.nativeTunnel.provider, 'cloudflare-named');
    assert.equal(pub.nativeTunnel.cloudflarePublicUrl, 'https://mcp.example.com');
    assert.equal(pub.nativeTunnel.hasToken, true);
    assert.equal(pub.nativeTunnel.hasCloudflareTunnelToken, true);
    assert.equal(pub.nativeTunnel.hasNgrokAuthToken, true);
    assert.ok(!pub.nativeTunnel.token.includes(token));
    assert.ok(!pub.nativeTunnel.cloudflareTunnelToken.includes(cfToken));
    assert.ok(!pub.nativeTunnel.ngrokAuthToken.includes(ngToken));

    // 提交空串/掩码保留旧凭证
    await store.save({
      nativeTunnel: {
        autoStart: false,
        token: pub.nativeTunnel.token,
        cloudflareTunnelToken: '',
        ngrokAuthToken: pub.nativeTunnel.ngrokAuthToken,
      },
    });
    const kept = await store.read();
    assert.equal(kept.nativeTunnel.token, token);
    assert.equal(kept.nativeTunnel.cloudflareTunnelToken, cfToken);
    assert.equal(kept.nativeTunnel.ngrokAuthToken, ngToken);

    // 显式清空凭证
    const cleared = await store.save({
      nativeTunnel: { clearCloudflareTunnelToken: true, clearNgrokAuthToken: true },
    });
    assert.equal(cleared.nativeTunnel.hasCloudflareTunnelToken, false);
    assert.equal(cleared.nativeTunnel.hasNgrokAuthToken, false);
    const afterClear = await store.read();
    assert.equal(afterClear.nativeTunnel.cloudflareTunnelToken, '');
    assert.equal(afterClear.nativeTunnel.ngrokAuthToken, '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('tools/call 保留多模态 content 与 structuredContent，输出 Schema 并支持渐进发现和任务工具', async () => {
  const tools = [
    { qualifiedName: 'workspace__list_files', serverId: 'workspace', serverName: '工作区', name: 'list_files', description: '列表', inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'object' } },
    ...Array.from({ length: 2 }, (_, i) => ({ qualifiedName: `remote__tool_${i}`, serverId: 'remote', serverName: '远端', name: `tool_${i}`, description: '远端工具', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } })),
  ];
  const mcp = {
    listTools: () => tools,
    searchTools: () => [tools[1]],
    callTool: async () => ({ content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }], structuredContent: { ok: true } }),
    callToolWithAutoAsync: async () => ({ content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }], structuredContent: { ok: true } }),
    startTask: () => ({ taskId: 'task-2', status: 'running' }),
    getTask: async () => ({ taskId: 'task-2', status: 'completed', content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] }),
    cancelTask: () => ({ ok: true }),
    listTasks: () => [],
  };
  const tunnel = new NativeMcpTunnel({
    mcp,
    getConfig: () => ({ toolDiscovery: { mode: 'progressive', keepBuiltinDirect: true }, asyncTasks: { enabled: true } }),
  });
  const listed = (await tunnel._handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).response.result.tools;
  assert.ok(listed.some((tool) => tool.name === 'gateway__search_tools'));
  assert.ok(listed.some((tool) => tool.name === 'gateway__get_task'));
  assert.deepEqual(listed.find((tool) => tool.name === 'workspace__list_files').outputSchema, { type: 'object' });
  const called = (await tunnel._handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'remote__tool_1', arguments: {} } })).response.result;
  assert.equal(called.content[0].type, 'image');
  assert.deepEqual(called.structuredContent, { ok: true });
  const searched = (await tunnel._handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gateway__search_tools', arguments: { query: 'tool' } } })).response.result;
  assert.match(searched.content[0].text, /inputSchema/);
  const started = (await tunnel._handleRpcMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gateway__start_task', arguments: { tool_name: 'remote__tool_1' } } })).response.result;
  assert.match(started.content[0].text, /task-2/);
});

test('工具发现模式、网关 annotations、禁用异步任务及任务失败边界', async () => {
  const tools = [
    { qualifiedName: 'workspace__read_file', serverId: 'workspace', serverName: '工作区', name: 'read_file' },
    { qualifiedName: 'remote__read_data', serverId: 'remote', serverName: '远端', name: 'read_data' },
  ];
  const makeTunnel = (config, taskResult = { status: 'completed' }) => new NativeMcpTunnel({
    mcp: {
      listTools: () => tools,
      searchTools: () => [],
      callTool: async () => ({}),
      callToolWithAutoAsync: async () => ({}),
      startTask: () => ({ taskId: 'test-task', status: 'running' }),
      getTask: async () => taskResult,
      cancelTask: () => ({ ok: true }),
      listTasks: () => [],
    },
    getConfig: () => config,
  });
  const listed = async (tunnel) => (await tunnel._handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).response.result.tools;
  const direct = await listed(makeTunnel({ toolDiscovery: { mode: 'direct' }, asyncTasks: { enabled: true } }));
  assert.ok(direct.some((tool) => tool.name === 'remote__read_data'));
  assert.ok(!direct.some((tool) => tool.name === 'gateway__search_tools'));
  assert.equal(direct.find((tool) => tool.name === 'gateway__get_task').annotations.readOnlyHint, true);
  assert.equal(direct.find((tool) => tool.name === 'gateway__list_tasks').annotations.destructiveHint, false);

  const progressive = await listed(makeTunnel({ toolDiscovery: { mode: 'progressive' }, asyncTasks: { enabled: true } }));
  assert.ok(progressive.some((tool) => tool.name === 'gateway__search_tools'));
  assert.equal(progressive.find((tool) => tool.name === 'gateway__invoke_tool').annotations.readOnlyHint, false);
  assert.equal(progressive.find((tool) => tool.name === 'gateway__start_task').annotations.readOnlyHint, false);
  assert.equal(progressive.find((tool) => tool.name === 'gateway__cancel_task').annotations.readOnlyHint, false);

  const autoBelow = await listed(makeTunnel({ toolDiscovery: { mode: 'auto', autoThreshold: 2 }, asyncTasks: { enabled: true } }));
  assert.ok(autoBelow.some((tool) => tool.name === 'remote__read_data'));
  assert.ok(!autoBelow.some((tool) => tool.name === 'gateway__search_tools'));
  const autoAbove = await listed(makeTunnel({ toolDiscovery: { mode: 'auto', autoThreshold: 1 }, asyncTasks: { enabled: true } }));
  assert.ok(autoAbove.some((tool) => tool.name === 'gateway__search_tools'));
  assert.ok(!autoAbove.some((tool) => tool.name === 'remote__read_data'));

  const disabled = makeTunnel({ toolDiscovery: { mode: 'direct' }, asyncTasks: { enabled: false } });
  for (const name of ['gateway__start_task', 'gateway__get_task', 'gateway__cancel_task', 'gateway__list_tasks']) {
    const result = (await disabled._handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: {} } })).response.result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /后台异步任务功能已禁用/);
  }
  const recursive = makeTunnel({ toolDiscovery: { mode: 'progressive' }, asyncTasks: { enabled: true } });
  for (const name of ['gateway__invoke_tool', 'gateway__start_task']) {
    const result = (await recursive._handleRpcMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: { tool_name: 'gateway__search_tools' } } })).response.result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /不能以 gateway__ 开头/);
  }
  const emptyName = (await recursive._handleRpcMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'gateway__invoke_tool', arguments: { tool_name: '  ' } } })).response.result;
  assert.equal(emptyName.isError, true);
  assert.match(emptyName.content[0].text, /非空工具名称/);
  for (const result of [
    { status: 'error', error: '后台任务执行失败：上游错误' },
    { status: 'not_found', error: '找不到后台任务' },
  ]) {
    const tunnel = makeTunnel({ toolDiscovery: { mode: 'direct' }, asyncTasks: { enabled: true } }, result);
    const response = (await tunnel._handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gateway__get_task', arguments: { task_id: 'missing' } } })).response.result;
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, new RegExp(result.error));
  }
});

test('tools/call 错误按 outboundRedaction 配置脱敏', async () => {
  const secret = 'sk-proj-abcdefghijklmnop1234567890';
  for (const enabled of [true, false]) {
    const tunnel = new NativeMcpTunnel({
      mcp: {
        listTools: () => [{ qualifiedName: 'remote__fail', serverId: 'remote', name: 'fail' }],
        callTool: async () => { throw new Error(`上游错误 ${secret}`); },
      },
      getConfig: () => ({ outboundRedaction: { enabled }, asyncTasks: { enabled: false } }),
    });
    const result = (await tunnel._handleRpcMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remote__fail', arguments: {} },
    })).response.result;
    assert.equal(result.isError, true);
    if (enabled) assert.doesNotMatch(result.content[0].text, /sk-proj-/);
    else assert.match(result.content[0].text, /sk-proj-/);
  }
});

test('NativeMcpTunnel 意外退出后复用端口和 token 重连，stop 清理重连定时器', async () => {
  const mcp = new McpManager();
  const children = [];
  const tunnel = new NativeMcpTunnel({
    mcp,
    reconnectBaseDelayMs: 10,
    reconnectMaxDelayMs: 20,
    getConfig: () => ({ nativeTunnel: { autoReconnect: true, maxReconnectAttempts: 2 } }),
    spawnImpl: () => {
      const child = makeFakeChild();
      children.push(child);
      setTimeout(() => child.stdout.emit('data', Buffer.from(`https://reconnect-${children.length}.trycloudflare.com\n`)), 5);
      return child;
    },
  });
  try {
    await tunnel.start({ token: 'fixed-token-1234567890', cloudflaredPath: process.execPath, provider: 'cloudflare-quick' });
    const port = tunnel.localPort;
    const token = tunnel.token;
    children[0].exitCode = 1;
    children[0].emit('exit', 1, null);
    for (let i = 0; i < 40 && (children.length < 2 || tunnel.state !== 'running'); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2);
    assert.equal(tunnel.state, 'running');
    assert.equal(tunnel.localPort, port);
    assert.equal(tunnel.token, token);
    children[1].exitCode = 1;
    children[1].emit('exit', 1, null);
    assert.equal(tunnel.state, 'reconnecting');
    await tunnel.stop();
    assert.equal(tunnel.reconnectTimer, null);
    assert.equal(tunnel.nextReconnectAt, null);
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
  }
});

test('NativeMcpTunnel 重连遇到 429 不可恢复错误时立即进入 error', async () => {
  const mcp = new McpManager();
  const children = [];
  const tunnel = new NativeMcpTunnel({
    mcp,
    reconnectBaseDelayMs: 10,
    reconnectMaxDelayMs: 10,
    getConfig: () => ({ nativeTunnel: { autoReconnect: true, maxReconnectAttempts: 5 } }),
    spawnImpl: () => {
      const child = makeFakeChild();
      children.push(child);
      setTimeout(() => {
        if (children.length === 1) child.stdout.emit('data', Buffer.from('https://reconnect-ok.trycloudflare.com\n'));
        else {
          child.stderr.emit('data', Buffer.from('quick tunnel provisioning failed with status 429\n'));
          child.exitCode = 1;
          child.emit('exit', 1, null);
        }
      }, 5);
      return child;
    },
  });
  try {
    await tunnel.start({ token: 'fixed-token-1234567890', cloudflaredPath: process.execPath, provider: 'cloudflare-quick' });
    children[0].exitCode = 1;
    children[0].emit('exit', 1, null);
    for (let i = 0; i < 50 && tunnel.state !== 'error'; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2);
    assert.equal(tunnel.state, 'error');
    assert.match(tunnel.getStatus().lastError, /429 限流/);
    assert.equal(tunnel.nextReconnectAt, null);
  } finally {
    await tunnel.dispose();
    await mcp.dispose();
  }
});

test('getTunnelDownloadSpec 与 NativeMcpTunnel 按需下载状态机（进度、解压、完成、失败与取消）', async () => {
  const cfSpec = getTunnelDownloadSpec('cloudflare-quick', { platform: 'win32', arch: 'x64', binDir: 'C:\\tmp\\bin' });
  assert.equal(cfSpec.tool, 'cloudflared');
  assert.equal(cfSpec.archive, false);
  assert.match(cfSpec.url, /cloudflared-windows-amd64\.exe$/);
  assert.equal(cfSpec.targetPath, join('C:\\tmp\\bin', 'cloudflared.exe'));

  const ngrokSpec = getTunnelDownloadSpec('ngrok', { platform: 'win32', arch: 'x64', binDir: 'C:\\tmp\\bin' });
  assert.equal(ngrokSpec.tool, 'ngrok');
  assert.equal(ngrokSpec.archive, true);
  assert.equal(ngrokSpec.entryName, 'ngrok.exe');
  assert.match(ngrokSpec.url, /ngrok-v3-stable-windows-amd64\.zip$/);

  assert.throws(() => getTunnelDownloadSpec('tailscale', { platform: 'win32' }), /仅支持一键下载/);
  assert.throws(() => getTunnelDownloadSpec('cloudflared', { platform: 'linux' }), /仅支持 Windows/);

  const tempDataDir = await mkdtemp(join(tmpdir(), 'gb-dl-test-'));
  const prevDataDir = process.env.AGY_GEMBRIDGE_DATA_DIR;
  process.env.AGY_GEMBRIDGE_DATA_DIR = tempDataDir;
  const mcp = new McpManager();
  const spawned = [];
  const tunnel = new NativeMcpTunnel({
    mcp,
    spawnImpl: (bin, args, opts) => {
      const child = makeFakeChild();
      spawned.push({ bin, args, env: opts?.env, child });
      return child;
    },
  });
  try {
    // 1. 正常下载与解压进度流转
    const started = await tunnel.startDownload('ngrok');
    assert.equal(started.tool, 'ngrok');
    assert.equal(started.state, 'downloading');
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].bin, 'powershell.exe');
    assert.equal(spawned[0].env.GB_DL_ARCHIVE, '1');
    assert.equal(spawned[0].env.GB_DL_ENTRY, 'ngrok.exe');

    // 下载中重复调用保持幂等，不重复拉起进程
    const dup = await tunnel.startDownload('ngrok');
    assert.equal(dup.state, 'downloading');
    assert.equal(spawned.length, 1);

    spawned[0].child.stdout.emit('data', Buffer.from('PROGRESS 500 1000\nSTAGE extracting\n'));
    assert.equal(tunnel.getStatus().downloads.ngrok.percent, 50);
    assert.equal(tunnel.getStatus().downloads.ngrok.stage, 'extracting');

    spawned[0].child.stdout.emit('data', Buffer.from(`DONE ${join(tempDataDir, 'bin', 'ngrok.exe')}\n`));
    spawned[0].child.exitCode = 0;
    spawned[0].child.emit('exit', 0, null);
    assert.equal(tunnel.getStatus().downloads.ngrok.state, 'done');
    assert.equal(tunnel.getStatus().downloads.ngrok.percent, 100);

    // 2. 下载失败记录错误信息
    await tunnel.startDownload('cloudflared');
    assert.equal(spawned.length, 2);
    spawned[1].child.stderr.emit('data', Buffer.from('HTTP 502 Bad Gateway\n'));
    spawned[1].child.exitCode = 1;
    spawned[1].child.emit('exit', 1, null);
    assert.equal(tunnel.getStatus().downloads.cloudflared.state, 'error');
    assert.match(tunnel.getStatus().downloads.cloudflared.error, /502 Bad Gateway/);

    // 3. 取消下载清理状态并结束子进程
    await tunnel.startDownload('cloudflared');
    assert.equal(spawned.length, 3);
    const canceled = tunnel.cancelDownload('cloudflared');
    assert.equal(canceled.ok, true);
    assert.equal(tunnel.getStatus().downloads.cloudflared, null);
    assert.equal(spawned[2].child.exitCode, 0);
  } finally {
    if (prevDataDir === undefined) delete process.env.AGY_GEMBRIDGE_DATA_DIR;
    else process.env.AGY_GEMBRIDGE_DATA_DIR = prevDataDir;
    await tunnel.dispose();
    await mcp.dispose();
    await rm(tempDataDir, { recursive: true, force: true });
  }
});
