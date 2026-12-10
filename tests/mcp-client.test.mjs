import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  McpManager, decodeToolName, encodeToolName,
  isLikelyReadOnlyTool, truncateToolOutput, redactSensitiveText
} from '../lib/mcp-client.mjs';

const node = process.execPath;
const toolList = [{ name: 'read_file', description: '读取文件', inputSchema: { type: 'object', properties: { path: { type: 'string', description: '文件路径' } }, required: ['path'] } }];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function requestBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8'); req.on('data', (chunk) => body += chunk);
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch (err) { reject(err); } });
  });
}

function rpcResult(message, method, tools = toolList) {
  if (method === 'initialize') return { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'http mock', version: '1' }, capabilities: { tools: {} } } };
  if (method === 'tools/list') return { jsonrpc: '2.0', id: message.id, result: { tools } };
  if (method === 'tools/call') return { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: `called:${message.params.arguments.path}` }] } };
  return null;
}

test('名称、输出截断与只读判定', () => {
  assert.equal(encodeToolName('a !b', 'read_file'), 'ab__read_file');
  assert.deepEqual(decodeToolName('server__tool__tail'), { serverId: 'server', toolName: 'tool__tail' });
  assert.equal(decodeToolName('__tool'), null);
  const clipped = truncateToolOutput('x'.repeat(1000), 100);
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.text.includes('输出过长'));
  assert.ok(clipped.text.length <= 100);
  assert.equal(isLikelyReadOnlyTool({ name: 'read_file' }), true);
  assert.equal(isLikelyReadOnlyTool({ name: 'read_and_write_file' }), false);
  assert.equal(isLikelyReadOnlyTool({ name: 'something', annotations: { readOnlyHint: true } }), true);
  assert.equal(isLikelyReadOnlyTool({ name: 'read_file', annotations: { readOnlyHint: false } }), false);
});

test('多模态结果透传并对文本与结构化内容脱敏', async (t) => {
  const builtin = {
    getRoots: () => ['.'],
    listTools: () => [{ name: 'read_data' }],
    callTool: async () => ({ content: [
      { type: 'text', text: 'key=sk-proj-abcdefghijklmnop1234567890' },
      { type: 'image', data: Buffer.from('image').toString('base64'), mimeType: 'image/png' },
      { type: 'resource', resource: { uri: 'file:///a', text: 'token=ghp_abcdefghijklmnopqrstuvwx' } },
    ], structuredContent: { value: 'sk-ant-abcdefghijklmnop1234567890' } }),
  };
  const manager = new McpManager({ builtinServer: builtin });
  t.after(() => manager.dispose());
  const result = await manager.callTool('workspace__read_data', {}, { maxOutputChars: 1000 });
  assert.equal(result.content[1].data, Buffer.from('image').toString('base64'));
  assert.match(result.content[0].text, /\[REDACTED:openai-key\]/);
  assert.match(result.content[2].resource.text, /\[REDACTED:github-token\]/);
  assert.match(result.structuredContent.value, /\[REDACTED:anthropic-key\]/);
  assert.equal(result.redactedCount, 3);
});

test('敏感文本脱敏覆盖常见凭据并支持显式关闭', async (t) => {
  const secret = [
    'AIza' + 'A'.repeat(35), 'ghp_' + 'a'.repeat(24), 'glpat-' + 'b'.repeat(24),
    'postgres://user:password123@db.example/x', 'API_KEY=abcd12345678',
    '-----BEGIN RSA PRIVATE KEY-----abc-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const redacted = redactSensitiveText(secret);
  assert.ok(redacted.count >= 6);
  assert.ok(!redacted.text.includes('password123'));
  const manager = new McpManager({ builtinServer: {
    getRoots: () => ['.'], listTools: () => [{ name: 'read_data' }],
    callTool: async () => ({ content: [{ type: 'text', text: 'sk-proj-abcdefghijklmnop1234567890' }] }),
  } });
  t.after(() => manager.dispose());
  const result = await manager.callTool('workspace__read_data', {}, { redactOutbound: false });
  assert.match(result.text, /sk-proj-/);
});

test('后台任务启动、等待、取消与自动转后台', async (t) => {
  const manager = new McpManager();
  manager.callTool = async (_name, _args, { signal } = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ text: 'done', content: [{ type: 'text', text: 'done' }] }), 90);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('调用已取消')); }, { once: true });
  });
  t.after(() => manager.dispose());
  const started = manager.startTask('srv__slow');
  assert.equal((await manager.getTask(started.taskId)).status, 'running');
  assert.equal((await manager.getTask(started.taskId, { waitMs: 200 })).status, 'completed');
  const canceled = manager.startTask('srv__slow');
  assert.deepEqual(manager.cancelTask(canceled.taskId), { ok: true });
  assert.equal((await manager.getTask(canceled.taskId, { waitMs: 100 })).status, 'canceled');
  const automatic = await manager.callToolWithAutoAsync('srv__slow', {}, { autoAsyncAfterMs: 10 });
  assert.equal(automatic.async, true);
  assert.equal((await manager.getTask(automatic.taskId, { waitMs: 200 })).status, 'completed');
});

test('自动转后台任务错误按出站脱敏开关保存', async (t) => {
  for (const enabled of [true, false]) {
    const manager = new McpManager();
    manager.outboundRedaction.enabled = enabled;
    manager.callTool = async () => {
      await sleep(20);
      throw new Error('请求失败：sk-proj-abcdefghijklmnop1234567890');
    };
    t.after(() => manager.dispose());
    const started = await manager.callToolWithAutoAsync('srv__slow', {}, { autoAsyncAfterMs: 1 });
    const task = await manager.getTask(started.taskId, { waitMs: 100 });
    assert.equal(task.status, 'error');
    if (enabled) assert.doesNotMatch(task.error, /sk-proj-/);
    else assert.match(task.error, /sk-proj-/);
  }
});

test('searchTools 支持关键词和服务筛选', async (t) => {
  const manager = new McpManager();
  await manager.syncFromConfig({ servers: [
    { id: 'one', name: 'Alpha', enabled: true, transport: 'stdio', command: node, args: ['-e', `
const r=require('node:readline').createInterface({input:process.stdin});r.on('line',l=>{const q=JSON.parse(l);let result;if(q.method==='initialize')result={protocolVersion:'2024-11-05',serverInfo:{},capabilities:{}};if(q.method==='tools/list')result={tools:[{name:'find_user',description:'搜索用户',inputSchema:{type:'object',properties:{email:{type:'string'}}}}]};if(result)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')});`] },
    { id: 'two', name: 'Beta', enabled: true, transport: 'stdio', command: node, args: ['-e', `
const r=require('node:readline').createInterface({input:process.stdin});r.on('line',l=>{const q=JSON.parse(l);let result;if(q.method==='initialize')result={protocolVersion:'2024-11-05',serverInfo:{},capabilities:{}};if(q.method==='tools/list')result={tools:[{name:'list_orders'}]};if(result)process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')});`] },
  ] });
  t.after(() => manager.dispose());
  assert.equal(manager.searchTools({ query: 'email' })[0].qualifiedName, 'one__find_user');
  assert.ok(manager.searchTools({ serverId: 'two' }).every((tool) => tool.serverId === 'two'));
});

test('stdio 初始化、工具调用、超长输出、取消和禁用工具', async (t) => {
  const manager = new McpManager();
  t.after(() => manager.dispose());
  await manager.syncFromConfig({ servers: [{ id: 'local', name: 'Local', enabled: true, transport: 'stdio', command: node, args: ['-e', `
const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',async l=>{let q=JSON.parse(l),send=r=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result:r})+'\\n');
if(q.method==='initialize')send({protocolVersion:'2024-11-05',serverInfo:{name:'stdio mock',version:'1'},capabilities:{tools:{}}});
if(q.method==='tools/list')send({tools:[{name:'read_file',inputSchema:{type:'object',properties:{path:{type:'string'}}}},{name:'slow_read'},{name:'long_read'}]});
if(q.method==='tools/call'){if(q.params.name==='slow_read'){await new Promise(r=>setTimeout(r,5000));send({content:[{type:'text',text:'late'}]})}else if(q.params.name==='long_read')send({content:[{type:'text',text:'A'.repeat(20000)}]});else send({content:[{type:'text',text:'read:'+q.params.arguments.path}]})}});`], disabledTools: ['locked'] }] });
  assert.equal(manager.getStatus().servers[0].state, 'connected');
  assert.equal((await manager.callTool('local__read_file', { path: 'a.txt' })).text, 'read:a.txt');
  const long = await manager.callTool('local__long_read', {}, { maxOutputChars: 200 });
  assert.equal(long.truncated, true);
  assert.ok(long.text.length <= 200);
  await assert.rejects(manager.callTool('local__locked'), /已禁用/);
  const pending = manager.callTool('local__slow_read', {}, { callId: 'slow-1', timeoutMs: 10000 });
  await sleep(80);
  assert.deepEqual(manager.cancelCall('slow-1'), { ok: true });
  await assert.rejects(pending, /取消/);
  assert.deepEqual(manager.cancelCall('missing'), { ok: false });
  await manager.syncFromConfig({ servers: [{ id: 'local', name: 'Local', enabled: false, transport: 'stdio', command: node, args: [], disabledTools: ['locked'] }] });
  assert.deepEqual(manager.listTools(), []);
  assert.equal(manager.listTools({ includeDisabled: true }).length, 3);
});

test('streamable-http 支持 JSON、SSE、session 与 manager 流程', async (t) => {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
    const message = await requestBody(req); seen.push({ method: message.method, session: req.headers['mcp-session-id'] });
    if (message.method.startsWith('notifications/')) { res.writeHead(202); return res.end(); }
    const response = rpcResult(message, message.method);
    res.setHeader('Mcp-Session-Id', 'session-1');
    if (message.method === 'tools/call' && req.headers.accept.includes('text/event-stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response));
  });
  const url = await listen(server);
  t.after(() => server.close());
  const manager = new McpManager();
  t.after(() => manager.dispose());
  const config = { id: 'http', name: 'HTTP', enabled: true, transport: 'streamable-http', url };
  assert.equal((await manager.testServer(config)).tools.length, 1);
  await manager.syncFromConfig({ servers: [config] });
  assert.equal((await manager.callTool('http__read_file', { path: 'b' })).text, 'called:b');
  assert.ok(seen.some((entry) => entry.session === 'session-1' && entry.method === 'tools/list'));
  assert.ok(manager.getLogs().length > 0);
});

test('传统 SSE endpoint、工具列表与调用', async (t) => {
  let endpointResponse;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages\n\n');
      endpointResponse = res;
      req.on('close', () => {});
      return;
    }
    if (req.method === 'POST' && req.url === '/messages') {
      const message = await requestBody(req);
      res.writeHead(202); res.end();
      if (message.id != null) setTimeout(() => endpointResponse?.write(`event: message\ndata: ${JSON.stringify(rpcResult(message, message.method))}\n\n`), 5);
      return;
    }
    res.writeHead(404); res.end();
  });
  const url = await listen(server);
  t.after(() => { endpointResponse?.end(); server.close(); });
  const manager = new McpManager();
  t.after(() => manager.dispose());
  await manager.syncFromConfig({ servers: [{ id: 'sse', enabled: true, transport: 'sse', url: `${url}/sse` }] });
  assert.equal(manager.listTools().length, 1);
  assert.equal((await manager.callTool('sse__read_file', { path: 'c' })).text, 'called:c');
});
