import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function encodeToolName(serverId, toolName) {
  const safeServerId = String(serverId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `${safeServerId}__${toolName}`;
}

export function decodeToolName(qualifiedName) {
  if (typeof qualifiedName !== 'string') return null;
  const split = qualifiedName.indexOf('__');
  if (split <= 0 || split + 2 >= qualifiedName.length) return null;
  return { serverId: qualifiedName.slice(0, split), toolName: qualifiedName.slice(split + 2) };
}

export function truncateToolOutput(text, maxChars = 16000) {
  text = String(text ?? '');
  maxChars = Math.max(0, Number(maxChars) || 0);
  if (text.length <= maxChars) return { text, rawLength: text.length, truncated: false };
  if (maxChars === 0) return { text: '', rawLength: text.length, truncated: true };
  const markerFor = (n) => `\n...[输出过长，已省略 ${n} 字符]...\n`;
  let omitted = Math.max(1, text.length - maxChars);
  let marker = markerFor(omitted);
  // 前后文本分别保留约 70% 和 25%；提示文字占用的空间从预算中扣除。
  const budget = Math.max(0, maxChars - marker.length);
  const front = Math.floor(budget * (70 / 95));
  const back = budget - front;
  omitted = text.length - front - back;
  marker = markerFor(omitted);
  const available = Math.max(0, maxChars - marker.length);
  const head = Math.floor(available * (70 / 95));
  const tail = available - head;
  omitted = text.length - head - tail;
  marker = markerFor(omitted);
  const clipped = `${text.slice(0, head)}${marker}${tail ? text.slice(-tail) : ''}`;
  return { text: clipped.length <= maxChars ? clipped : clipped.slice(0, maxChars), rawLength: text.length, truncated: true };
}

const READ_WORDS = /\b(read|get|list|search|find|grep|glob|inspect|status|diff|log|tree|view|show|cat|ls|fetch|query|describe|lookup)\b/i;
const WRITE_WORDS = /\b(write|edit|delete|remove|run|exec|shell|bash|cmd|create|update|commit|push|apply|patch|save|set|send|post|put)\b/i;

export function isLikelyReadOnlyTool(tool) {
  if (tool?.annotations?.readOnlyHint === true) return true;
  if (tool?.annotations?.readOnlyHint === false) return false;
  const name = String(tool?.name ?? '').replace(/[_\-.]+/g, ' ');
  return READ_WORDS.test(name) && !WRITE_WORDS.test(name);
}

function rpcError(error) {
  const message = error?.message ?? String(error);
  return new Error(`MCP 请求失败：${message}`);
}

class RpcTransport {
  constructor(server) {
    this.server = server;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
  }
  id() { return this.nextId++; }
  resolve(message) {
    if (message?.id == null) return;
    const pending = this.pending.get(String(message.id));
    if (!pending) return;
    this.pending.delete(String(message.id));
    clearTimeout(pending.timer);
    message.error ? pending.reject(new Error(message.error.message ?? JSON.stringify(message.error))) : pending.resolve(message.result);
  }
  request(method, params = {}, options = {}) {
    if (this.closed) return Promise.reject(new Error('MCP 连接已关闭'));
    const id = this.id();
    const timeoutMs = options.timeoutMs ?? 30000;
    const requestController = new AbortController();
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        requestController.abort();
        this.notify('notifications/cancelled', { requestId: id, reason: '请求超时' }).catch(() => {});
        reject(new Error(`请求 ${method} 超时（${timeoutMs} 毫秒）`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(String(id), { resolve, reject, timer });
      Promise.resolve(this.send({ jsonrpc: '2.0', id, method, params }, requestController.signal)).catch((err) => {
        const item = this.pending.get(String(id));
        if (item) { this.pending.delete(String(id)); clearTimeout(item.timer); item.reject(err); }
      });
    });
    if (options.signal) {
      if (options.signal.aborted) {
        this.pending.delete(String(id));
        this.notify('notifications/cancelled', { requestId: id, reason: '调用已取消' }).catch(() => {});
        return Promise.reject(new Error('调用已取消'));
      }
      const abort = () => {
        const item = this.pending.get(String(id));
        if (!item) return;
        this.pending.delete(String(id));
        clearTimeout(item.timer);
        requestController.abort();
        this.notify('notifications/cancelled', { requestId: id, reason: '调用已取消' }).catch(() => {});
        item.reject(new Error('调用已取消'));
      };
      options.signal.addEventListener('abort', abort, { once: true });
      promise.finally(() => options.signal.removeEventListener('abort', abort)).catch(() => {});
    }
    return promise;
  }
  async notify(method, params = {}) {
    if (this.closed) return;
    return this.send({ jsonrpc: '2.0', method, params });
  }
  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'gembridge', version: '1.0.0' }
    }, { timeoutMs: 30000 });
    this.serverInfo = result?.serverInfo ?? {};
    this.protocolVersion = result?.protocolVersion ?? '2025-03-26';
    await this.notify('notifications/initialized');
    this.tools = [];
    let cursor;
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs: 30000 });
      this.tools.push(...(page?.tools ?? []));
      cursor = page?.nextCursor;
    } while (cursor);
    return this.tools;
  }
  async callTool(name, args, options) {
    return this.request('tools/call', { name, arguments: args }, options);
  }
  failAll(error) {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
  }
}

class StdioTransport extends RpcTransport {
  constructor(server) { super(server); this.stderrLines = []; }
  async connect() {
    let command = this.server.command;
    let args = [...(this.server.args ?? [])];
    const options = { cwd: this.server.cwd, env: { ...process.env, ...(this.server.env ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };
    if (process.platform === 'win32' && (/\.(cmd|bat)$/i.test(command) || /^(npx|npm)$/i.test(command))) {
      const quoted = [command, ...args].map((part) => `"${String(part).replaceAll('"', '""')}"`).join(' ');
      command = process.env.ComSpec ?? 'cmd.exe';
      args = ['/d', '/s', '/c', quoted];
    }
    if (!command) throw new Error('stdio 配置缺少 command');
    this.child = spawn(command, args, options);
    this.child.on('error', (err) => this.failAll(new Error(`MCP 子进程错误：${err.message}${this.stderrLines.length ? `；stderr: ${this.stderrLines.join(' | ')}` : ''}`)));
    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
        if (!line) continue;
        try { this.resolve(JSON.parse(line)); } catch { /* 忽略非 JSON 噪声行 */ }
      }
    });
    this.child.stderr.setEncoding('utf8');
    let stderrBuffer = '';
    this.child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk;
      const lines = stderrBuffer.split(/\r?\n/); stderrBuffer = lines.pop() ?? '';
      this.stderrLines.push(...lines.filter(Boolean));
      this.stderrLines = this.stderrLines.slice(-20);
    });
    this.child.on('exit', (code, signal) => {
      this.failAll(new Error(`MCP 子进程已退出（${signal ?? code}）${this.stderrLines.length ? `；stderr: ${this.stderrLines.join(' | ')}` : ''}`));
    });
    await new Promise((resolve, reject) => {
      if (this.child.pid) return resolve();
      this.child.once('spawn', resolve);
      this.child.once('error', reject);
    });
  }
  send(message) {
    return new Promise((resolve, reject) => this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => error ? reject(error) : resolve()));
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.failAll(new Error('MCP 连接已关闭'));
    if (!this.child || this.child.exitCode !== null) return;
    this.child.kill();
    await Promise.race([new Promise((resolve) => this.child.once('exit', resolve)), delay(1500)]);
    if (this.child.exitCode === null) this.child.kill('SIGKILL');
  }
}

class HttpTransport extends RpcTransport {
  constructor(server) { super(server); this.sessionId = null; }
  async send(message, signal) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.server.headers ?? {}) };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const response = await fetch(this.server.url, { method: 'POST', headers, body: JSON.stringify(message), signal });
    const sid = response.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (message.id == null) {
      if (![200, 202, 204].includes(response.status)) throw new Error(`HTTP ${response.status}`);
      if (response.body) await response.body.cancel().catch(() => {});
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) {
      const result = await readSseResponse(response, String(message.id));
      this.resolve(result);
    } else {
      const body = await response.json();
      if (Array.isArray(body)) body.forEach((item) => this.resolve(item));
      else this.resolve(body);
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.failAll(new Error('MCP 连接已关闭'));
    if (this.sessionId) {
      try { await fetch(this.server.url, { method: 'DELETE', headers: { ...(this.server.headers ?? {}), 'Mcp-Session-Id': this.sessionId } }); } catch { /* 尽力清理会话 */ }
    }
  }
}

async function readSseResponse(response, expectedId) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
        if (!data) continue;
        try {
          const item = JSON.parse(data);
          if (String(item.id) === expectedId) return item;
        } catch { /* SSE 可含非 JSON 心跳 */ }
      }
    }
  } finally { reader.releaseLock(); }
  throw new Error('SSE 响应流提前关闭，未收到对应请求结果');
}

class SseTransport extends RpcTransport {
  constructor(server) { super(server); this.events = new EventEmitter(); this.abortController = new AbortController(); }
  async connect() {
    const response = await fetch(this.server.url, { headers: { accept: 'text/event-stream', ...(this.server.headers ?? {}) }, signal: this.abortController.signal });
    if (!response.ok || !response.body) throw new Error(`SSE 连接失败：HTTP ${response.status}`);
    this.readerTask = this.readEvents(response.body);
    this.endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 SSE endpoint 超时')), 15000);
      this.events.once('endpoint', (value) => { clearTimeout(timer); resolve(new URL(value, this.server.url).href); });
      this.events.once('failure', (err) => { clearTimeout(timer); reject(err); });
    });
  }
  async readEvents(body) {
    const reader = body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '');
          const event = block.match(/^event:\s*(.+)$/m)?.[1]?.trim();
          const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
          if (event === 'endpoint') this.events.emit('endpoint', data);
          if (event === 'message') { try { this.resolve(JSON.parse(data)); } catch { /* 忽略无效消息 */ } }
        }
      }
      if (!this.closed) this.events.emit('failure', new Error('SSE 连接断开'));
      this.failAll(new Error('SSE 连接断开'));
    } catch (err) { if (!this.closed) this.events.emit('failure', err); this.failAll(err); }
    finally { reader.releaseLock(); }
  }
  async send(message, signal) {
    if (!this.endpoint) throw new Error('SSE endpoint 尚未就绪');
    const headers = { 'content-type': 'application/json', ...(this.server.headers ?? {}) };
    const requestSignal = signal ? AbortSignal.any([signal, this.abortController.signal]) : this.abortController.signal;
    const response = await fetch(this.endpoint, { method: 'POST', headers, body: JSON.stringify(message), signal: requestSignal });
    if (![200, 202, 204].includes(response.status)) throw new Error(`SSE POST 失败：HTTP ${response.status}`);
    if (response.body) await response.body.cancel().catch(() => {});
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.abortController.abort(); this.failAll(new Error('MCP 连接已关闭'));
    await Promise.race([this.readerTask, delay(500)]);
  }
}

async function createConnection(server) {
  const transport = server.transport === 'stdio' ? new StdioTransport(server)
    : server.transport === 'sse' ? new SseTransport(server)
      : server.transport === 'streamable-http' ? new HttpTransport(server)
        : null;
  if (!transport) throw new Error(`不支持的 MCP 传输类型：${server.transport}`);
  try {
    if (transport instanceof StdioTransport || transport instanceof SseTransport) await transport.connect();
    const tools = await transport.initialize();
    return { transport, tools, serverInfo: transport.serverInfo };
  } catch (error) {
    await transport.close().catch(() => {});
    throw rpcError(error);
  }
}

function stringifyContent(content = []) {
  return content.map((item) => {
    if (item?.type === 'text') return item.text ?? '';
    if (item?.type === 'resource') return item.resource?.text ?? `[资源: ${item.resource?.uri ?? '未知'}]`;
    if (item?.type === 'image') return `[图片 ${item.mimeType ?? '未知类型'}, ${Math.ceil(String(item.data ?? '').length * 3 / 4 / 1024)}KB]`;
    if (item?.type === 'audio') return `[音频 ${item.mimeType ?? '未知类型'}, ${Math.ceil(String(item.data ?? '').length * 3 / 4 / 1024)}KB]`;
    if (item?.resource?.text) return item.resource.text;
    return item?.text ?? '';
  }).filter(Boolean).join('\n');
}

const MAX_BINARY_BYTES = 16 * 1024 * 1024;
const SECRET_PATTERNS = [
  { type: 'private-key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { type: 'anthropic-key', regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
  { type: 'openai-key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g },
  { type: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { type: 'github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { type: 'gitlab-token', regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { type: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { type: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { type: 'stripe-key', regex: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g },
  { type: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { type: 'connection-password', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?|https?):\/\/([^/\s:@]+):([^/\s@]+)@/gi, replace: (match, user, password) => match.replace(password, '[REDACTED:connection-password]') },
  { type: 'authorization', regex: /\b(authorization\s*:\s*(?:bearer|basic)\s+)[^\s,;]+/gi, replace: (_match, prefix) => `${prefix}[REDACTED:authorization]` },
  { type: 'config-secret', regex: /^(\s*[\w.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CLIENT_SECRET)[\w.-]*\s*[=:]\s*)(["']?)([^\s"'#]{8,})\2(\s*(?:#.*)?)$/gim,
    replace: (match, prefix, quote, value, suffix) => {
      if (/^(?:your[_-].*|x{3,}|\*{3,}|<.*>|\[REDACTED(?::[^\]]+)?\])$/i.test(value)) return match;
      return `${prefix}${quote}[REDACTED:config-secret]${quote}${suffix}`;
    } },
];

export function redactSensitiveText(value) {
  let text = String(value ?? '');
  let count = 0;
  for (const item of SECRET_PATTERNS) {
    item.regex.lastIndex = 0;
    text = text.replace(item.regex, (...args) => {
      const match = args[0];
      const replaced = item.replace ? item.replace(...args) : `[REDACTED:${item.type}]`;
      if (replaced !== match) count += 1;
      return replaced;
    });
  }
  return { text, count };
}

export function redactStructuredValue(value) {
  let count = 0;
  const visit = (item) => {
    if (typeof item === 'string') {
      const result = redactSensitiveText(item);
      count += result.count;
      return result.text;
    }
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, visit(entry)]));
    }
    return item;
  };
  return { value: visit(value), count };
}

function binarySize(value) {
  if (typeof value !== 'string') return Infinity;
  return Math.ceil(value.length * 3 / 4);
}

function normalizeToolResult(result, { maxOutputChars, redactOutbound }) {
  const maxChars = Math.max(0, Number(maxOutputChars) || 0);
  let remaining = maxChars;
  let redactedCount = 0;
  let contentTruncated = false;
  const content = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text') {
      const redacted = redactOutbound ? redactSensitiveText(item.text ?? '') : { text: String(item.text ?? ''), count: 0 };
      redactedCount += redacted.count;
      const clipped = truncateToolOutput(redacted.text, remaining);
      contentTruncated ||= clipped.truncated;
      remaining = Math.max(0, remaining - clipped.text.length);
      content.push({ ...item, text: clipped.text });
    } else if (item.type === 'image' || item.type === 'audio') {
      if (binarySize(item.data) > MAX_BINARY_BYTES) {
        content.push({ type: 'text', text: `[${item.type === 'image' ? '图片' : '音频'}过大，已省略]` });
      } else {
        content.push({ type: item.type, data: item.data, mimeType: item.mimeType, ...(item.annotations ? { annotations: item.annotations } : {}) });
      }
    } else if (item.type === 'resource') {
      const resource = { ...(item.resource ?? {}) };
      if (typeof resource.text === 'string') {
        const redacted = redactOutbound ? redactSensitiveText(resource.text) : { text: resource.text, count: 0 };
        redactedCount += redacted.count;
        const clipped = truncateToolOutput(redacted.text, remaining);
        contentTruncated ||= clipped.truncated;
        resource.text = clipped.text;
        remaining = Math.max(0, remaining - clipped.text.length);
      }
      if (resource.blob && binarySize(resource.blob) > MAX_BINARY_BYTES) {
        delete resource.blob;
        resource.text = `${resource.text ?? ''}${resource.text ? '\n' : ''}[资源二进制内容过大，已省略]`;
      }
      content.push({ ...item, resource });
    } else if (item.type === 'resource_link') {
      const link = { ...item };
      for (const key of ['name', 'description']) {
        if (typeof link[key] === 'string' && redactOutbound) {
          const redacted = redactSensitiveText(link[key]);
          link[key] = redacted.text;
          redactedCount += redacted.count;
        }
      }
      content.push(link);
    } else {
      content.push(item);
    }
  }
  let structuredContent;
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    const redacted = redactOutbound ? redactStructuredValue(result.structuredContent) : { value: result.structuredContent, count: 0 };
    structuredContent = redacted.value;
    redactedCount += redacted.count;
  }
  const rawText = stringifyContent(content);
  const output = truncateToolOutput(rawText, maxChars);
  return { content, ...(structuredContent === undefined ? {} : { structuredContent }), text: output.text, rawLength: output.rawLength, truncated: output.truncated || contentTruncated, redactedCount };
}

export class McpManager {
  constructor({ store, onChange = () => {}, builtinServer = null } = {}) {
    this.store = store;
    this.onChange = onChange;
    this.builtinServer = builtinServer;
    this.builtinConfig = { enabled: true, followHostWorkspace: true, roots: [], allowRunCommand: true, timeoutMs: 180000, disabledTools: [] };
    this.hostWorkspaceRoots = [];
    this.hasHostReport = false;
    this.connections = new Map();
    this.configs = new Map();
    this.states = new Map();
    this.logs = [];
    this.activeCalls = new Map();
    this.tasks = new Map();
    this.outboundRedaction = { enabled: true };
    this.asyncTasks = { enabled: true, autoAsyncAfterMs: 25000, maxTasks: 50 };
  }
  _changed() { try { this.onChange(this.getStatus()); } catch { /* 外部订阅回调不能破坏连接 */ } }
  _disabled(config, toolName) { return (config.disabledTools ?? []).includes(toolName); }
  _applyBuiltinRoots() {
    if (!this.builtinServer) return [];
    const manual = this.builtinConfig?.roots ?? [];
    const host = this.hasHostReport
      ? this.hostWorkspaceRoots
      : (this.hostWorkspaceRoots.length ? this.hostWorkspaceRoots : (this.builtinConfig?.lastHostRoots ?? []));
    const combined = this.builtinConfig?.followHostWorkspace !== false
      ? [...manual, ...host]
      : [...manual];
    this.builtinServer.setRoots(combined);
    this.builtinServer.setAllowRunCommand(this.builtinConfig?.allowRunCommand !== false);
    return this.builtinServer.getRoots();
  }
  setHostWorkspaceRoots(roots = []) {
    this.hasHostReport = true;
    this.hostWorkspaceRoots = Array.isArray(roots) ? roots.filter(Boolean) : [];
    const effective = this._applyBuiltinRoots();
    this._changed();
    return effective;
  }
  getEffectiveWorkspaceRoots() {
    return this.builtinServer ? this.builtinServer.getRoots() : [];
  }
  async syncFromConfig(config) {
    this.outboundRedaction = { enabled: config?.outboundRedaction?.enabled !== false };
    this.asyncTasks = { enabled: config?.asyncTasks?.enabled !== false, autoAsyncAfterMs: config?.asyncTasks?.autoAsyncAfterMs ?? 25000, maxTasks: config?.asyncTasks?.maxTasks ?? 50 };
    if (config && !Array.isArray(config) && config.builtinWorkspace && this.builtinServer) {
      this.builtinConfig = { ...this.builtinConfig, ...config.builtinWorkspace };
      this._applyBuiltinRoots();
    }
    const servers = Array.isArray(config) ? config : config?.servers ?? [];
    const desired = new Map(servers.map((server) => [server.id, server]));
    for (const [id, current] of this.configs) {
      const next = desired.get(id);
      if (!next || !next.enabled || JSON.stringify(current) !== JSON.stringify(next)) {
        const knownTools = this.states.get(id)?.tools ?? [];
        await this.connections.get(id)?.transport.close();
        this.connections.delete(id); this.states.delete(id); this.configs.delete(id);
        if (next && !next.enabled) {
          this.states.set(id, { state: 'disabled', tools: knownTools, serverInfo: null, lastError: null, updatedAt: new Date().toISOString() });
        }
      }
    }
    for (const server of servers) {
      this.configs.set(server.id, server);
      if (!server.enabled) {
        const tools = this.states.get(server.id)?.tools ?? [];
        this.states.set(server.id, { state: 'disabled', tools, serverInfo: null, lastError: null, updatedAt: new Date().toISOString() });
        continue;
      }
      if (this.connections.has(server.id)) continue;
      const state = { state: 'connecting', tools: [], serverInfo: null, lastError: null, updatedAt: new Date().toISOString() };
      this.states.set(server.id, state);
      try {
        const connection = await createConnection(server);
        this.connections.set(server.id, connection);
        Object.assign(state, { state: 'connected', tools: connection.tools, serverInfo: connection.serverInfo, updatedAt: new Date().toISOString() });
      } catch (error) {
        Object.assign(state, { state: 'error', lastError: error.message, updatedAt: new Date().toISOString() });
      }
    }
    this._changed();
    return this.getStatus();
  }
  async refreshAll() {
    const full = this.store ? await this.store.read() : null;
    const servers = full ? full.servers : [...this.configs.values()];
    const snapshot = servers.map((server) => ({ ...server }));
    for (const [id, conn] of this.connections) {
      await conn.transport.close().catch(() => {});
      this.connections.delete(id);
    }
    this.states.clear();
    this.configs.clear();
    return this.syncFromConfig(full ? { ...full, servers: snapshot } : snapshot);
  }
  async refreshServer(serverId) {
    const config = this.configs.get(serverId);
    if (!config) throw new Error(`找不到 MCP 服务：${serverId}`);
    await this.connections.get(serverId)?.transport.close(); this.connections.delete(serverId);
    this.states.delete(serverId); this.configs.delete(serverId);
    await this.syncFromConfig([...this.configs.values(), config]);
    return this.getStatus().servers.find((server) => server.id === serverId);
  }
  async testServer(serverConfig) {
    let connection;
    try {
      connection = await createConnection({ ...serverConfig, enabled: true });
      return { ok: true, serverInfo: connection.serverInfo, tools: connection.tools };
    } finally { await connection?.transport.close(); }
  }
  listTools({ includeDisabled = false } = {}) {
    const result = [];
    if (this.builtinServer) {
      const enabled = this.builtinConfig?.enabled !== false && this.builtinServer.getRoots().length > 0;
      const disabledSet = new Set(this.builtinConfig?.disabledTools ?? []);
      for (const tool of this.builtinServer.listTools()) {
        const disabled = !enabled || disabledSet.has(tool.name);
        if (disabled && !includeDisabled) continue;
        result.push({
          qualifiedName: encodeToolName('workspace', tool.name),
          serverId: 'workspace',
          serverName: '内置本地工作区（开箱即用）',
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema ?? {},
          ...(tool.outputSchema && typeof tool.outputSchema === 'object' ? { outputSchema: tool.outputSchema } : {}),
          annotations: tool.annotations ?? {},
          readOnly: isLikelyReadOnlyTool(tool),
          disabled,
          builtin: true,
        });
      }
    }
    for (const [serverId, state] of this.states) {
      const config = this.configs.get(serverId);
      for (const tool of state.tools ?? []) {
        const disabled = !config?.enabled || this._disabled(config, tool.name);
        if (disabled && !includeDisabled) continue;
        result.push({
          qualifiedName: encodeToolName(serverId, tool.name), serverId, serverName: config?.name ?? serverId,
          name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? {},
          ...(tool.outputSchema && typeof tool.outputSchema === 'object' ? { outputSchema: tool.outputSchema } : {}),
          annotations: tool.annotations ?? {}, readOnly: isLikelyReadOnlyTool(tool), disabled
        });
      }
    }
    return result;
  }
  async callTool(qualifiedName, args = {}, options = {}) {
    const parsed = decodeToolName(qualifiedName);
    if (!parsed) throw new Error('工具名称格式无效');
    const isBuiltin = parsed.serverId === 'workspace' && Boolean(this.builtinServer);
    const config = isBuiltin ? this.builtinConfig : this.configs.get(parsed.serverId);
    const connection = isBuiltin ? null : this.connections.get(parsed.serverId);
    if (isBuiltin) {
      if (config?.enabled === false) throw new Error('内置本地工作区未启用');
      if (!this.builtinServer.getRoots().length) throw new Error('尚未授权工作区目录，请先在侧栏配置或打开项目会话');
      if (this._disabled(config, parsed.toolName)) throw new Error(`工具已禁用：${parsed.toolName}`);
    } else {
      if (!config?.enabled || !connection) throw new Error(`MCP 服务未启用或未连接：${parsed.serverId}`);
      if (this._disabled(config, parsed.toolName)) throw new Error(`工具已禁用：${parsed.toolName}`);
    }
    const callId = options.callId ?? randomUUID();
    if (this.activeCalls.has(callId)) throw new Error(`调用 ID 已存在：${callId}`);
    const controller = new AbortController();
    const abortFromSignal = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    options.signal?.addEventListener('abort', abortFromSignal, { once: true });
    const started = Date.now();
    this.activeCalls.set(callId, { controller, qualifiedName, serverId: parsed.serverId, toolName: parsed.toolName, startedAt: started });
    let result, error;
    try {
      const timeoutMs = options.timeoutMs ?? config?.timeoutMs ?? 300000;
      result = isBuiltin
        ? await this.builtinServer.callTool(parsed.toolName, args, { timeoutMs, signal: controller.signal })
        : await connection.transport.callTool(parsed.toolName, args, { timeoutMs, signal: controller.signal });
    } catch (err) { error = err; }
    finally { this.activeCalls.delete(callId); options.signal?.removeEventListener('abort', abortFromSignal); }
    const output = normalizeToolResult(result, {
      maxOutputChars: options.maxOutputChars ?? 16000,
      redactOutbound: options.redactOutbound ?? this.outboundRedaction.enabled,
    });
    const errorMessage = error?.message ? (options.redactOutbound ?? this.outboundRedaction.enabled ? redactSensitiveText(error.message).text : error.message) : null;
    const canceled = Boolean(error && controller.signal.aborted);
    const ok = !error && !result?.isError;
    const status = canceled ? 'canceled' : ok ? 'ok' : 'error';
    const log = {
      callId, qualifiedName, serverId: parsed.serverId, toolName: parsed.toolName,
      args: JSON.stringify(args).slice(0, 1000), ok, status,
      error: errorMessage?.slice(0, 300) ?? null,
      output: output.text.slice(0, 500),
      summary: output.text.slice(0, 500),
      durationMs: Date.now() - started,
      startedAt: started,
      at: new Date().toISOString()
    };
    this.logs.push(log); this.logs = this.logs.slice(-50); this._changed();
    if (error) throw error;
    return { callId, qualifiedName, serverId: parsed.serverId, toolName: parsed.toolName, ok: !result?.isError, isError: Boolean(result?.isError), content: output.content, ...(output.structuredContent === undefined ? {} : { structuredContent: output.structuredContent }), text: output.text, rawLength: output.rawLength, truncated: output.truncated, redactedCount: output.redactedCount, durationMs: log.durationMs };
  }
  _trimTasks() {
    const maxTasks = Math.max(1, Number(this.asyncTasks.maxTasks) || 50);
    while (this.tasks.size > maxTasks) {
      const oldest = [...this.tasks.values()].find((task) => task.status !== 'running');
      if (!oldest) break;
      this.tasks.delete(oldest.taskId);
    }
  }
  startTask(qualifiedName, args = {}, options = {}) {
    const taskId = randomUUID();
    const startedAt = Date.now();
    const controller = new AbortController();
    const task = { taskId, qualifiedName, status: 'running', startedAt, finishedAt: null, durationMs: null, error: null, result: null, controller };
    this.tasks.set(taskId, task);
    const promise = this.callTool(qualifiedName, args, { ...options, signal: controller.signal });
    task.promise = promise.then((result) => {
      task.status = 'completed'; task.result = result; task.finishedAt = Date.now(); task.durationMs = task.finishedAt - startedAt;
      return result;
    }, (error) => {
      task.status = controller.signal.aborted ? 'canceled' : 'error';
      task.error = (options.redactOutbound ?? this.outboundRedaction.enabled) ? redactSensitiveText(error?.message ?? String(error)).text : (error?.message ?? String(error));
      task.finishedAt = Date.now(); task.durationMs = task.finishedAt - startedAt;
      throw error;
    }).finally(() => { this._trimTasks(); this._changed(); });
    task.promise.catch(() => {});
    this._changed();
    return { taskId, qualifiedName, status: 'running', startedAt: new Date(startedAt).toISOString() };
  }
  async callToolWithAutoAsync(qualifiedName, args = {}, options = {}) {
    const threshold = options.autoAsyncAfterMs ?? this.asyncTasks.autoAsyncAfterMs;
    if (threshold <= 0 || options.disableAutoAsync) return this.callTool(qualifiedName, args, options);
    const taskId = randomUUID();
    const startedAt = Date.now();
    const controller = new AbortController();
    const task = { taskId, qualifiedName, status: 'running', startedAt, finishedAt: null, durationMs: null, error: null, result: null, controller };
    const promise = this.callTool(qualifiedName, args, { ...options, signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal });
    const completion = promise.then((result) => {
      if (this.tasks.has(taskId)) { task.status = 'completed'; task.result = result; task.finishedAt = Date.now(); task.durationMs = task.finishedAt - startedAt; }
      return result;
    }, (error) => {
      if (this.tasks.has(taskId)) {
        const message = error?.message ?? String(error);
        task.status = controller.signal.aborted ? 'canceled' : 'error';
        task.error = (options.redactOutbound ?? this.outboundRedaction.enabled) ? redactSensitiveText(message).text : message;
        task.finishedAt = Date.now(); task.durationMs = task.finishedAt - startedAt;
      }
      throw error;
    }).finally(() => { this._trimTasks(); this._changed(); });
    task.promise = completion;
    completion.catch(() => {});
    let timeoutTimer;
    const first = await Promise.race([
      completion.then((result) => ({ result }), (error) => ({ error })),
      new Promise((resolve) => { timeoutTimer = setTimeout(() => resolve({ timeout: true }), threshold); timeoutTimer.unref?.(); }),
    ]);
    clearTimeout(timeoutTimer);
    if (!first.timeout) {
      if (first.error) throw first.error;
      return first.result;
    }
    this.tasks.set(taskId, task);
    this._trimTasks();
    this._changed();
    const text = `任务已转入后台运行，task_id=${taskId}。可调用 gateway__get_task 查询结果，或 gateway__cancel_task 取消。`;
    return { async: true, taskId, status: 'running', qualifiedName, elapsedMs: Date.now() - startedAt, text, content: [{ type: 'text', text }], structuredContent: { taskId, status: 'running', qualifiedName, instructions: text } };
  }
  async getTask(taskId, { waitMs = 0 } = {}) {
    const task = this.tasks.get(taskId);
    if (!task) return { taskId, status: 'not_found', error: '找不到后台任务' };
    if (task.status === 'running' && waitMs > 0) await Promise.race([task.promise.catch(() => {}), delay(Math.min(25000, waitMs))]);
    if (task.status !== 'running') return { taskId, qualifiedName: task.qualifiedName, status: task.status, startedAt: new Date(task.startedAt).toISOString(), finishedAt: new Date(task.finishedAt).toISOString(), durationMs: task.durationMs, error: task.error, ...(task.result ? { ...task.result } : {}) };
    return { taskId, qualifiedName: task.qualifiedName, status: 'running', startedAt: new Date(task.startedAt).toISOString(), elapsedMs: Date.now() - task.startedAt, text: '任务仍在运行，可稍后再次查询或取消。' };
  }
  listTasks() {
    return [...this.tasks.values()].reverse().map((task) => ({ taskId: task.taskId, qualifiedName: task.qualifiedName, status: task.status, startedAt: new Date(task.startedAt).toISOString(), finishedAt: task.finishedAt ? new Date(task.finishedAt).toISOString() : null, durationMs: task.durationMs, error: task.error }));
  }
  cancelTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return { ok: false };
    task.controller.abort();
    return { ok: true };
  }
  searchTools({ query = '', serverId = '', limit = 15 } = {}) {
    const tools = this.listTools().filter((tool) => !serverId || tool.serverId === serverId);
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return tools.slice(0, Math.max(1, limit)).map(({ qualifiedName, serverId: id, serverName, name, description, readOnly }) => ({ qualifiedName, serverId: id, serverName, name, description, readOnly }));
    const scored = tools.map((tool) => {
      const haystack = [tool.name, tool.qualifiedName, tool.serverName, tool.description, ...Object.keys(tool.inputSchema?.properties ?? {})].join(' ').toLowerCase();
      const score = words.reduce((sum, word) => sum + (haystack.includes(word) ? 1 : 0), 0);
      return { tool, score };
    }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, limit)).map(({ tool }) => ({ ...tool }));
  }
  cancelCall(callId) {
    const call = this.activeCalls.get(callId);
    if (!call) return { ok: false };
    call.controller.abort();
    return { ok: true };
  }
  getStatus() {
    const servers = [];
    if (this.builtinServer) {
      const enabled = this.builtinConfig?.enabled !== false;
      const roots = this.builtinServer.getRoots();
      const tools = this.builtinServer.listTools();
      servers.push({
        id: 'workspace',
        name: '内置本地工作区（开箱即用）',
        enabled,
        transport: 'builtin',
        state: !enabled ? 'disabled' : (roots.length ? 'connected' : 'error'),
        toolCount: enabled && roots.length ? tools.length : 0,
        serverInfo: { name: 'gembridge-builtin-workspace', version: '1.0.0' },
        lastError: enabled && !roots.length ? '等待工作区目录（请打开项目会话或在上方手动添加目录）' : null,
        updatedAt: new Date().toISOString(),
        builtin: true,
        roots,
      });
    }
    for (const [id, config] of this.configs) {
      const state = this.states.get(id) ?? {};
      servers.push({ id, name: config.name ?? id, enabled: Boolean(config.enabled), transport: config.transport, state: state.state ?? 'disconnected', toolCount: state.tools?.length ?? 0, serverInfo: state.serverInfo ?? null, lastError: state.lastError ?? null, updatedAt: state.updatedAt ?? null });
    }
    return {
      servers,
      totalTools: this.listTools({ includeDisabled: false }).length,
      activeCalls: this.activeCalls.size,
      effectiveWorkspaceRoots: this.getEffectiveWorkspaceRoots(),
    };
  }
  getLogs() {
    const running = [...this.activeCalls.entries()].map(([callId, item]) => ({
      callId, qualifiedName: item.qualifiedName, serverId: item.serverId, toolName: item.toolName,
      status: 'running', ok: false, error: null, summary: '执行中…', output: '',
      durationMs: Date.now() - item.startedAt, startedAt: item.startedAt, at: new Date(item.startedAt).toISOString()
    }));
    return [...running, ...this.logs.slice().reverse().map((entry) => ({ ...entry }))];
  }
  async dispose() {
    for (const task of this.tasks.values()) if (task.status === 'running') task.controller.abort();
    for (const call of this.activeCalls.values()) call.controller.abort();
    await Promise.all([...this.connections.values()].map(({ transport }) => transport.close().catch(() => {})));
    await this.builtinServer?.close?.().catch(() => {});
    this.connections.clear(); this.configs.clear(); this.states.clear(); this._changed();
  }
}
