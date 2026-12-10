import { readFile, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const TRANSPORTS = ['streamable-http', 'sse', 'stdio'];
const TUNNEL_PROVIDERS = ['cloudflare-quick', 'cloudflare-named', 'ngrok', 'tailscale'];
const HEADER_SECRET = /authorization|token|api[-_]?key|secret|cookie|password/i;
const ENV_SECRET = /token|key|secret|pass|auth|cookie/i;
const MASK = '••••••••';

export function defaultConfig() {
  return {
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
  };
}

function object(value, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value;
}
function text(value, field, max = 8192) {
  if (typeof value !== 'string' || value.length > max || /[\r\n]/.test(value)) throw new Error(`${field} 格式无效`);
  return value;
}
function boundedInt(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${field} 应在 ${min} 到 ${max} 之间`);
  return value;
}
function stringArray(value, field, maxCount = 256) {
  if (!Array.isArray(value) || value.length > maxCount) throw new Error(`${field} 格式无效`);
  return [...new Set(value.map((entry) => text(entry, field, 2048)))];
}
function stringMap(value, field, maxValue = 8192) {
  object(value, `${field} 格式无效`);
  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    text(key, field, 256);
    if (!key || /[\r\n]/.test(key)) throw new Error(`${field} 键格式无效`);
    result[key] = text(entry, field, maxValue);
  }
  return result;
}
function validServer(input) {
  object(input, '服务器配置格式无效');
  const id = text(input.id, '服务器 ID', 64);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('服务器 ID 格式无效');
  const name = text(input.name, '服务器名称', 120).trim();
  if (!name) throw new Error('服务器名称不能为空');
  const transport = input.transport;
  if (!TRANSPORTS.includes(transport)) throw new Error('不支持的服务器传输方式');
  const enabled = input.enabled === undefined ? true : input.enabled;
  if (typeof enabled !== 'boolean') throw new Error('服务器启用状态必须是布尔值');
  const url = input.url === undefined ? '' : text(input.url, '服务器 URL', 4096).trim();
  if (transport === 'stdio') {
    if (input.command === undefined || !text(input.command, '服务器命令', 2048).trim()) throw new Error('stdio 服务器必须提供命令');
  } else {
    if (!url) throw new Error('HTTP 服务器必须提供 URL');
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('服务器 URL 格式无效'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('服务器 URL 必须使用 HTTP 或 HTTPS');
  }
  const command = input.command === undefined ? '' : text(input.command, '服务器命令', 2048);
  const args = input.args === undefined ? [] : stringArray(input.args, '服务器参数', 256);
  const cwd = input.cwd === undefined ? '' : text(input.cwd, '工作目录', 4096);
  const env = stringMap(input.env === undefined ? {} : input.env, '环境变量');
  const headers = stringMap(input.headers === undefined ? {} : input.headers, '请求头', 8192);
  const disabledTools = input.disabledTools === undefined ? [] : stringArray(input.disabledTools, '禁用工具', 512);
  const timeoutMs = input.timeoutMs === undefined ? undefined : boundedInt(input.timeoutMs, '服务器超时', 5000, 600000);
  return { id, name, enabled, transport, url, headers, command, args, cwd, env,
    ...(timeoutMs === undefined ? {} : { timeoutMs }), disabledTools };
}

export function normalizeConfig(patch = {}, previous = defaultConfig()) {
  object(patch, '配置格式无效');
  object(previous, '配置格式无效');
  const base = defaultConfig();
  const config = {
    defaultTimeoutMs: typeof previous.defaultTimeoutMs === 'number' ? previous.defaultTimeoutMs : base.defaultTimeoutMs,
    maxOutputChars: typeof previous.maxOutputChars === 'number' ? previous.maxOutputChars : base.maxOutputChars,
    builtinWorkspace: { ...base.builtinWorkspace, ...(previous.builtinWorkspace || {}) },
    nativeTunnel: { ...base.nativeTunnel, ...(previous.nativeTunnel || {}) },
    outboundRedaction: { ...base.outboundRedaction, ...(previous.outboundRedaction || {}) },
    asyncTasks: { ...base.asyncTasks, ...(previous.asyncTasks || {}) },
    toolDiscovery: { ...base.toolDiscovery, ...(previous.toolDiscovery || {}) },
    servers: Array.isArray(previous.servers) ? previous.servers : [],
  };
  if (['auto', 'localhost-run', 'cloudflared'].includes(config.nativeTunnel.provider)) {
    config.nativeTunnel.provider = 'cloudflare-quick';
  }
  if (patch.builtinWorkspace !== undefined) {
    const bw = object(patch.builtinWorkspace, '内置工作区配置格式无效');
    const next = { ...config.builtinWorkspace };
    for (const field of ['enabled', 'followHostWorkspace', 'allowRunCommand']) {
      if (bw[field] !== undefined && typeof bw[field] !== 'boolean') throw new Error(`builtinWorkspace.${field} 必须是布尔值`);
      if (bw[field] !== undefined) next[field] = bw[field];
    }
    if (bw.roots !== undefined) {
      next.roots = stringArray(bw.roots, '工作区目录', 16).map(r => r.trim()).filter(Boolean);
    }
    if (bw.lastHostRoots !== undefined) {
      next.lastHostRoots = stringArray(bw.lastHostRoots, '最近宿主工作区目录', 16).map(r => r.trim()).filter(Boolean);
    }
    if (bw.disabledTools !== undefined) {
      next.disabledTools = stringArray(bw.disabledTools, '内置工作区禁用工具', 64);
    }
    if (bw.timeoutMs !== undefined) {
      next.timeoutMs = boundedInt(bw.timeoutMs, 'builtinWorkspace.timeoutMs', 5000, 600000);
    }
    config.builtinWorkspace = next;
  }
  if (patch.nativeTunnel !== undefined) {
    const nt = object(patch.nativeTunnel, '原生隧道配置格式无效');
    const next = { ...config.nativeTunnel };
    for (const field of ['autoStart', 'autoReconnect']) {
      if (nt[field] !== undefined && typeof nt[field] !== 'boolean') throw new Error(`nativeTunnel.${field} 必须是布尔值`);
      if (nt[field] !== undefined) next[field] = nt[field];
    }
    if (nt.maxReconnectAttempts !== undefined) {
      next.maxReconnectAttempts = boundedInt(nt.maxReconnectAttempts, 'nativeTunnel.maxReconnectAttempts', 0, 100);
    }
    if (nt.provider !== undefined) {
      if (!TUNNEL_PROVIDERS.includes(nt.provider)) throw new Error('不支持的原生隧道通道');
      next.provider = nt.provider;
    }
    if (nt.localPort !== undefined) {
      if (!Number.isInteger(nt.localPort) || (nt.localPort !== 0 && (nt.localPort < 1024 || nt.localPort > 65535))) {
        throw new Error('nativeTunnel.localPort 应为 0 或 1024 到 65535 之间的整数');
      }
      next.localPort = nt.localPort;
    }
    for (const [field, label] of [
      ['cloudflaredPath', 'cloudflared 路径'],
      ['ngrokPath', 'ngrok 路径'],
      ['tailscalePath', 'Tailscale 路径'],
    ]) {
      if (nt[field] !== undefined) next[field] = text(nt[field], label, 2048).trim();
    }
    for (const [field, clearField, label] of [
      ['cloudflareTunnelToken', 'clearCloudflareTunnelToken', 'Cloudflare 命名隧道令牌'],
      ['ngrokAuthToken', 'clearNgrokAuthToken', 'ngrok 令牌'],
    ]) {
      if (nt[clearField] !== undefined && typeof nt[clearField] !== 'boolean') {
        throw new Error(`${clearField} 必须是布尔值`);
      }
      const prior = config.nativeTunnel[field] || '';
      if (nt[clearField] === true) {
        next[field] = '';
      } else if (nt[field] !== undefined) {
        const value = text(nt[field], label, 4096).trim();
        const isMasked = value === '' || value === MASK || (prior && value === `${MASK}${prior.slice(-4)}`);
        if (!isMasked) next[field] = value;
      }
      delete next[clearField];
    }
    if (nt.cloudflarePublicUrl !== undefined) {
      const value = text(nt.cloudflarePublicUrl, 'Cloudflare 公网地址', 4096).trim();
      if (!value) next.cloudflarePublicUrl = '';
      else {
        let parsed;
        try { parsed = new URL(value); } catch { throw new Error('Cloudflare 公网地址必须是有效的 HTTPS URL'); }
        if (parsed.protocol !== 'https:') throw new Error('Cloudflare 公网地址必须使用 HTTPS');
        next.cloudflarePublicUrl = parsed.origin;
      }
    }
    if (nt.ngrokDomain !== undefined) {
      let value = text(nt.ngrokDomain, 'ngrok 域名', 253).trim();
      if (/^https?:\/\//i.test(value)) {
        try { value = new URL(value).hostname; } catch { throw new Error('ngrok 域名格式无效'); }
      }
      if (value && (!/^[A-Za-z0-9.-]+$/.test(value) || value.startsWith('.') || value.endsWith('.') || value.includes('..') || value.split('.').some((part) => !part || part.startsWith('-') || part.endsWith('-')))) {
        throw new Error('ngrok 域名格式无效');
      }
      next.ngrokDomain = value;
    }
    if (nt.token !== undefined) {
      const rawToken = text(nt.token, '原生隧道密钥', 256).trim();
      const priorToken = config.nativeTunnel.token || '';
      const isMasked = rawToken === MASK || (priorToken && rawToken === `${MASK}${priorToken.slice(-4)}`);
      if (!isMasked) {
        if (rawToken && !/^[A-Za-z0-9_-]{16,128}$/.test(rawToken)) {
          throw new Error('原生隧道密钥格式无效（需 16~128 位字母、数字、- 或 _）');
        }
        next.token = rawToken;
      }
    }
    config.nativeTunnel = next;
  }
  if (patch.outboundRedaction !== undefined) {
    const redaction = object(patch.outboundRedaction, '出站脱敏配置格式无效');
    if (redaction.enabled !== undefined) {
      if (typeof redaction.enabled !== 'boolean') throw new Error('outboundRedaction.enabled 必须是布尔值');
      config.outboundRedaction.enabled = redaction.enabled;
    }
  }
  if (patch.asyncTasks !== undefined) {
    const tasks = object(patch.asyncTasks, '异步任务配置格式无效');
    if (tasks.enabled !== undefined) {
      if (typeof tasks.enabled !== 'boolean') throw new Error('asyncTasks.enabled 必须是布尔值');
      config.asyncTasks.enabled = tasks.enabled;
    }
    if (tasks.autoAsyncAfterMs !== undefined) {
      if (!Number.isInteger(tasks.autoAsyncAfterMs) || (tasks.autoAsyncAfterMs !== 0 && (tasks.autoAsyncAfterMs < 1000 || tasks.autoAsyncAfterMs > 300000))) {
        throw new Error('asyncTasks.autoAsyncAfterMs 应为 0 或 1000 到 300000 之间的整数');
      }
      config.asyncTasks.autoAsyncAfterMs = tasks.autoAsyncAfterMs;
    }
    if (tasks.maxTasks !== undefined) config.asyncTasks.maxTasks = boundedInt(tasks.maxTasks, 'asyncTasks.maxTasks', 5, 200);
  }
  if (patch.toolDiscovery !== undefined) {
    const discovery = object(patch.toolDiscovery, '工具发现配置格式无效');
    if (discovery.mode !== undefined) {
      if (!['auto', 'direct', 'progressive'].includes(discovery.mode)) throw new Error('toolDiscovery.mode 必须是 auto、direct 或 progressive');
      config.toolDiscovery.mode = discovery.mode;
    }
    if (discovery.autoThreshold !== undefined) config.toolDiscovery.autoThreshold = boundedInt(discovery.autoThreshold, 'toolDiscovery.autoThreshold', 1, 200);
    if (discovery.keepBuiltinDirect !== undefined) {
      if (typeof discovery.keepBuiltinDirect !== 'boolean') throw new Error('toolDiscovery.keepBuiltinDirect 必须是布尔值');
      config.toolDiscovery.keepBuiltinDirect = discovery.keepBuiltinDirect;
    }
  }
  for (const [field, min, max] of [['defaultTimeoutMs', 5000, 600000], ['maxOutputChars', 1000, 200000]]) {
    if (patch[field] !== undefined) config[field] = boundedInt(patch[field], field, min, max);
  }
  if (patch.servers !== undefined) {
    if (!Array.isArray(patch.servers) || patch.servers.length > 32) throw new Error('服务器列表格式无效');
    const previousServers = new Map(config.servers.map((server) => [server.id, server]));
    const updated = new Map();
    for (const raw of patch.servers) {
      const candidate = { ...raw };
      const old = previousServers.get(candidate.id);
      for (const [field, regex, clearList] of [
        ['headers', HEADER_SECRET, candidate.clearHeaders],
        ['env', ENV_SECRET, candidate.clearEnvKeys],
      ]) {
        const supplied = candidate[field] ?? {};
        object(supplied, `${field} 格式无效`);
        const clears = clearList === undefined ? [] : stringArray(clearList, `clear${field}`);
        const prior = old?.[field] ?? {};
        const merged = { ...supplied };
        for (const key of Object.keys(prior)) {
          if (!regex.test(key)) continue;
          if (clears.includes(key)) { delete merged[key]; continue; }
          if (Object.hasOwn(supplied, key) && (supplied[key] === '' || supplied[key] === MASK || supplied[key] === `${MASK}${prior[key].slice(-4)}`)) merged[key] = prior[key];
        }
        candidate[field] = merged;
        delete candidate[field === 'headers' ? 'clearHeaders' : 'clearEnvKeys'];
      }
      updated.set(candidate.id, validServer(candidate));
    }
    config.servers = [...updated.values()];
    if (config.servers.length > 32) throw new Error('服务器最多支持 32 个');
  }
  delete config.nativeTunnel.clearCloudflareTunnelToken;
  delete config.nativeTunnel.clearNgrokAuthToken;
  return config;
}

function mask(value) { return value.length > 12 ? `${MASK}${value.slice(-4)}` : MASK; }
export function publicConfig(config) {
  const safe = structuredClone(config);
  const base = defaultConfig();
  safe.nativeTunnel = { ...base.nativeTunnel, ...safe.nativeTunnel };
  safe.outboundRedaction = { ...base.outboundRedaction, ...safe.outboundRedaction };
  safe.asyncTasks = { ...base.asyncTasks, ...safe.asyncTasks };
  safe.toolDiscovery = { ...base.toolDiscovery, ...safe.toolDiscovery };
  if (safe.nativeTunnel) {
    const rawToken = safe.nativeTunnel.token || '';
    safe.nativeTunnel = {
      ...safe.nativeTunnel,
      hasToken: Boolean(rawToken),
      token: rawToken ? mask(rawToken) : '',
    };
    const cloudflareToken = safe.nativeTunnel.cloudflareTunnelToken || '';
    const ngrokToken = safe.nativeTunnel.ngrokAuthToken || '';
    safe.nativeTunnel.hasCloudflareTunnelToken = Boolean(cloudflareToken);
    safe.nativeTunnel.cloudflareTunnelToken = cloudflareToken ? mask(cloudflareToken) : '';
    safe.nativeTunnel.hasNgrokAuthToken = Boolean(ngrokToken);
    safe.nativeTunnel.ngrokAuthToken = ngrokToken ? mask(ngrokToken) : '';
  }
  safe.servers = safe.servers.map((server) => {
    const secretHeaders = [], secretEnvKeys = [];
    for (const [key, value] of Object.entries(server.headers)) if (HEADER_SECRET.test(key)) { secretHeaders.push(key); server.headers[key] = value ? mask(value) : ''; }
    for (const [key, value] of Object.entries(server.env)) if (ENV_SECRET.test(key)) { secretEnvKeys.push(key); server.env[key] = value ? mask(value) : ''; }
    return { ...server, secretHeaders, secretEnvKeys };
  });
  return safe;
}

export function parseMcpServersImport(rawJson) {
  let parsed = rawJson;
  if (typeof rawJson === 'string') {
    try { parsed = JSON.parse(rawJson); } catch { throw new Error('MCP 配置 JSON 格式无效'); }
  }
  object(parsed, 'MCP 配置格式无效');
  const source = parsed.mcpServers ?? parsed;
  object(source, 'MCP 服务器列表格式无效');
  return Object.entries(source).map(([id, server]) => {
    object(server, 'MCP 服务器配置格式无效');
    const transport = server.transport ?? (server.command ? 'stdio' :
      server.url ? (/\/sse(?:[/?#]|$)/i.test(server.url) ? 'sse' : 'streamable-http') : undefined);
    return { id: server.id ?? id, name: server.name ?? id, ...server, transport };
  });
}

export class ConfigStore {
  constructor(options = {}) {
    this.dataDir = resolve(typeof options === 'string' ? options :
      options.dataDir || process.env.AGY_GEMBRIDGE_DATA_DIR || process.env.AGY_ANTIGRAVITY_GEMINI_BROWSER_DATA_DIR || join(homedir(), '.gemini', 'config', 'gembridge'));
    this.path = join(this.dataDir, 'config.json');
    this.queue = Promise.resolve();
  }
  async read() {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8'));
      // 兼容旧版 config.json 中的历史隧道通道名称，自动平滑迁移
      if (parsed?.nativeTunnel && ['auto', 'localhost-run', 'cloudflared'].includes(parsed.nativeTunnel.provider)) {
        parsed.nativeTunnel = { ...parsed.nativeTunnel, provider: 'cloudflare-quick' };
      }
      return normalizeConfig(parsed);
    }
    catch (error) {
      if (error.code === 'ENOENT') return defaultConfig();
      throw new Error(`无法读取配置文件：${error.message}`);
    }
  }
  async getPublic() { return publicConfig(await this.read()); }
  async preview(patch) { return normalizeConfig(patch, await this.read()); }
  async save(patch) {
    const operation = this.queue.then(async () => {
      const config = await this.preview(patch);
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const temporary = join(this.dataDir, `.config-${randomUUID()}.tmp`);
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try { await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, 'utf8'); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, this.path);
      } finally { await unlink(temporary).catch(() => {}); }
      return publicConfig(config);
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
  async importMcpServers(rawJson) {
    const current = await this.read();
    const imported = parseMcpServersImport(rawJson);
    return this.save({ servers: [...current.servers, ...imported] });
  }
}
