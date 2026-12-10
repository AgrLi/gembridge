import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigStore, defaultConfig, normalizeConfig, parseMcpServersImport, publicConfig,
} from '../lib/config-store.mjs';

test('default config and store paths', async () => {
  assert.deepEqual(defaultConfig(), {
    defaultTimeoutMs: 180000,
    maxOutputChars: 16000,
    builtinWorkspace: {
      enabled: true, followHostWorkspace: true, roots: [], lastHostRoots: [],
      allowRunCommand: true, timeoutMs: 180000, disabledTools: [],
    },
    nativeTunnel: {
      autoStart: false,
      autoReconnect: true,
      maxReconnectAttempts: 10,
      provider: 'cloudflare-quick',
      token: '',
      localPort: 0,
      cloudflaredPath: '',
      cloudflareTunnelToken: '',
      cloudflarePublicUrl: '',
      ngrokPath: '',
      ngrokAuthToken: '',
      ngrokDomain: '',
      tailscalePath: '',
    },
    outboundRedaction: { enabled: true },
    asyncTasks: { enabled: true, autoAsyncAfterMs: 25000, maxTasks: 50 },
    toolDiscovery: { mode: 'auto', autoThreshold: 24, keepBuiltinDirect: true },
    servers: [],
  });
  // 兼容旧配置中的历史网页桥接与旧通道字段，不抛错且自动迁移
  const migrated = normalizeConfig({ maxOutputChars: 20000 }, {
    ...defaultConfig(),
    nativeTunnel: { ...defaultConfig().nativeTunnel, provider: 'localhost-run' },
  });
  assert.equal(migrated.maxOutputChars, 20000);
  assert.equal(migrated.nativeTunnel.provider, 'cloudflare-quick');
  assert.equal('executionMode' in migrated, false);
  assert.equal(new ConfigStore('G:/tmp/demo').path, 'G:\\tmp\\demo\\config.json');
});

test('新增配置默认值、保存、公开配置和旧版配置兼容', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-config-new-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore(dir);
  const saved = await store.save({
    nativeTunnel: { autoReconnect: false, maxReconnectAttempts: 0 },
    outboundRedaction: { enabled: false },
    asyncTasks: { enabled: false, autoAsyncAfterMs: 0, maxTasks: 200 },
    toolDiscovery: { mode: 'progressive', autoThreshold: 200, keepBuiltinDirect: false },
  });
  assert.equal(saved.nativeTunnel.autoReconnect, false);
  assert.equal(saved.nativeTunnel.maxReconnectAttempts, 0);
  assert.deepEqual(saved.outboundRedaction, { enabled: false });
  assert.deepEqual(saved.asyncTasks, { enabled: false, autoAsyncAfterMs: 0, maxTasks: 200 });
  assert.deepEqual(saved.toolDiscovery, { mode: 'progressive', autoThreshold: 200, keepBuiltinDirect: false });
  assert.deepEqual(publicConfig({ servers: [], nativeTunnel: {} }).outboundRedaction, { enabled: true });
  assert.deepEqual(publicConfig({ servers: [], nativeTunnel: {} }).asyncTasks, defaultConfig().asyncTasks);
  assert.deepEqual(publicConfig({ servers: [], nativeTunnel: {} }).toolDiscovery, defaultConfig().toolDiscovery);

  const { writeFile } = await import('node:fs/promises');
  await writeFile(store.path, JSON.stringify({ nativeTunnel: {}, servers: [] }), 'utf8');
  const legacy = await store.read();
  assert.equal(legacy.nativeTunnel.autoReconnect, true);
  assert.equal(legacy.nativeTunnel.maxReconnectAttempts, 10);
  assert.deepEqual(legacy.outboundRedaction, { enabled: true });
  assert.deepEqual(legacy.asyncTasks, defaultConfig().asyncTasks);
  assert.deepEqual(legacy.toolDiscovery, defaultConfig().toolDiscovery);
});

test('normalize adds, updates and retains servers; explicit clear removes secrets', () => {
  const one = normalizeConfig({ servers: [{ id: 'a', name: 'A', transport: 'stdio', command: 'x',
    headers: { Authorization: 'Bearer secret' }, env: { API_TOKEN: 'secret-env' } }] });
  const two = normalizeConfig({ servers: [{ id: 'a', name: 'A2', transport: 'stdio', command: 'x',
    headers: { Authorization: '' }, env: { API_TOKEN: '••••••••' } }] }, one);
  assert.equal(two.servers.length, 1);
  assert.equal(two.servers[0].name, 'A2');
  assert.equal(two.servers[0].headers.Authorization, 'Bearer secret');
  assert.equal(two.servers[0].env.API_TOKEN, 'secret-env');
  const cleared = normalizeConfig({ servers: [{ id: 'a', name: 'A', transport: 'stdio', command: 'x',
    headers: {}, env: {}, clearHeaders: ['Authorization'], clearEnvKeys: ['API_TOKEN'] }] }, two);
  assert.deepEqual(cleared.servers[0].headers, {});
  assert.deepEqual(cleared.servers[0].env, {});
  assert.deepEqual(normalizeConfig({ servers: [] }, cleared).servers, []);
});

test('public config masks secret values and identifies keys', () => {
  const config = normalizeConfig({ servers: [{ id: 's', name: 'S', transport: 'stdio', command: 'x',
    headers: { Authorization: 'Bearer abcdefghijklmnop' }, env: { API_TOKEN: 'tiny' } }] });
  const safe = publicConfig(config);
  assert.equal(safe.servers[0].headers.Authorization, '••••••••mnop');
  assert.deepEqual(safe.servers[0].secretHeaders, ['Authorization']);
  assert.equal(safe.servers[0].env.API_TOKEN, '••••••••');
  assert.deepEqual(safe.servers[0].secretEnvKeys, ['API_TOKEN']);
  assert.equal(config.servers[0].headers.Authorization, 'Bearer abcdefghijklmnop');
});

test('imports stdio, HTTP and SSE MCP servers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore({ dataDir: dir });
  await store.importMcpServers(JSON.stringify({ mcpServers: {
    local: { command: 'node', args: ['server.js'] },
    remote: { url: 'https://example.test/mcp' },
    events: { url: 'http://localhost/sse' },
  } }));
  const servers = (await store.read()).servers;
  assert.deepEqual(servers.map((server) => server.transport), ['stdio', 'streamable-http', 'sse']);
});

test('rejects invalid configuration fields', () => {
  assert.throws(() => normalizeConfig({ nativeTunnel: { provider: 'invalid' } }));
  assert.throws(() => normalizeConfig({ defaultTimeoutMs: 1000 }));
  assert.throws(() => normalizeConfig({ maxOutputChars: 500 }));
  assert.throws(() => normalizeConfig({ servers: [{ id: 'bad id', name: 'x', transport: 'stdio', command: 'x' }] }));
  assert.throws(() => normalizeConfig({ servers: [{ id: 'x', name: 'x', transport: 'stdio' }] }));
  assert.throws(() => normalizeConfig({ servers: [{ id: 'x', name: 'x', transport: 'sse', url: 'file:///x' }] }));
  for (const value of [1, 'true', null]) {
    assert.throws(() => normalizeConfig({ nativeTunnel: { autoReconnect: value } }));
    assert.throws(() => normalizeConfig({ outboundRedaction: { enabled: value } }));
    assert.throws(() => normalizeConfig({ asyncTasks: { enabled: value } }));
    assert.throws(() => normalizeConfig({ toolDiscovery: { keepBuiltinDirect: value } }));
  }
  for (const value of [-1, 101, 1.5]) assert.throws(() => normalizeConfig({ nativeTunnel: { maxReconnectAttempts: value } }));
  for (const value of [-1, 1, 999, 300001, 25000.5]) assert.throws(() => normalizeConfig({ asyncTasks: { autoAsyncAfterMs: value } }));
  for (const value of [4, 201, 5.5]) assert.throws(() => normalizeConfig({ asyncTasks: { maxTasks: value } }));
  for (const value of [0, 201, 2.5]) assert.throws(() => normalizeConfig({ toolDiscovery: { autoThreshold: value } }));
  assert.throws(() => normalizeConfig({ toolDiscovery: { mode: 'invalid' } }));
});

test('serial concurrent saves leave valid complete config and no temp files', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore(dir);
  await Promise.all([
    store.save({ defaultTimeoutMs: 120000 }),
    store.save({ nativeTunnel: { provider: 'ngrok', ngrokDomain: 'https://demo.ngrok-free.app/' } }),
    store.save({ maxOutputChars: 32000 }),
  ]);
  const data = await readFile(store.path, 'utf8');
  assert.doesNotThrow(() => JSON.parse(data));
  const final = await store.read();
  assert.equal(final.defaultTimeoutMs, 120000);
  assert.equal(final.nativeTunnel.provider, 'ngrok');
  assert.equal(final.nativeTunnel.ngrokDomain, 'demo.ngrok-free.app');
  assert.equal(final.maxOutputChars, 32000);
  assert.deepEqual((await import('node:fs/promises')).readdir ? (await (await import('node:fs/promises')).readdir(dir)).filter((name) => name.endsWith('.tmp')) : [], []);
});

test('parses direct MCP object and validates explicit transport', () => {
  assert.equal(parseMcpServersImport({ x: { command: 'run' } })[0].transport, 'stdio');
  assert.throws(() => normalizeConfig({ servers: parseMcpServersImport({ x: { transport: 'bad' } }) }));
});

test('ConfigStore.read 平滑迁移旧版 config.json 中的 auto/localhost-run 通道', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-config-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ConfigStore(dir);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(store.path, JSON.stringify({
    enabled: true,
    executionMode: 'autoReadOnly',
    nativeTunnel: { autoStart: false, provider: 'auto', cloudflaredPath: '', token: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' },
    servers: [],
  }), 'utf8');
  const loaded = await store.read();
  assert.equal(loaded.nativeTunnel.provider, 'cloudflare-quick');
  assert.equal(loaded.nativeTunnel.token, 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6');
});
