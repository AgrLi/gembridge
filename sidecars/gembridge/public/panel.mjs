(() => {
'use strict';
const root = document.querySelector('#app');
const base = new URL('.', location.href);
const state = {
  value: null, editorId: null, dirty: false, polling: false,
  openDetails: new Set(), providerMenuOpen: false, dismissedTunnelError: '',
  localWorkspaceUris: null, syncingWorkspace: false,
  shortcuts: null, shortcutsLoading: false,
};
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
};
const button = (text, action, cls = '') => {
  const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', action); return b;
};
const api = async (path, body) => {
  const request = window.sidecar?.fetch || fetch;
  const url = new URL(path.replace(/^\//, ''), base).href;
  const response = await request(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin', cache: 'no-store',
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
};
const toast = el('div', 'toast');
toast.id = 'global-message';
toast.setAttribute('role', 'status');
toast.setAttribute('aria-live', 'polite');
toast.hidden = true;
const toastText = el('span', 'toast-text');
const toastClose = button('×', () => { toast.hidden = true; clearTimeout(toastTimer); }, 'toast-close');
toastClose.setAttribute('aria-label', '关闭提示');
toast.append(toastText, toastClose);
document.body.append(toast);
let toastTimer = null;
function notify(text, error = false) {
  if (!text) { toast.hidden = true; return; }
  toastText.textContent = String(text);
  toast.dataset.error = String(Boolean(error));
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 7000 : 4000);
}
async function act(label, path, body, refresh = true) {
  try { const result = await api(path, body); notify(`${label}成功`); if (refresh) await load(); return result; }
  catch (e) { notify(`${label}失败：${e.message}`, true); throw e; }
}
function openBrowser(uri) {
  const fn = window.sidecar?.ui?.toggleAuxPane;
  if (!fn) { notify('当前环境不支持打开侧栏浏览器', true); return; }
  try { fn({ tabType: 'browserView', uri }); } catch (e) { notify(`打开失败：${e.message}`, true); }
}
function section(title, cls = '') {
  const s = el('section', cls); const head = el('div', 'title-row'); head.append(el('h2', '', title)); s.append(head); return s;
}
function makeDetails(id, summaryText) {
  const details = el('details');
  details.id = id;
  details.open = state.openDetails.has(id);
  details.addEventListener('toggle', () => {
    if (details.open) state.openDetails.add(id);
    else state.openDetails.delete(id);
  });
  details.append(el('summary', '', summaryText));
  return details;
}
function renderHeader(data) {
  const s = el('section', 'quick');
  const header = el('header'); const brand = el('div', 'brand');
  const logoImg = el('img', 'logo');
  logoImg.src = new URL('assets/logo.svg', base).href;
  logoImg.alt = '';
  brand.append(logoImg, el('h1', '', 'GemBridge'));
  header.append(brand);
  s.append(header);
  const mcp = data.mcpStatus || {}, tunnel = data.tunnelStatus || {};
  const servers = mcp.servers || [];
  const line = el('div', 'statusline');
  const goodServers = servers.filter(x => x.state === 'connected').length;
  const tunnelDot = tunnel.state === 'running' ? 'ok' : ['starting', 'reconnecting'].includes(tunnel.state) ? 'busy' : tunnel.state === 'error' ? 'bad' : '';
  const tunnelText = tunnel.state === 'running' ? '原生隧道运行中' : tunnel.state === 'starting' ? '原生隧道启动中'
    : tunnel.state === 'reconnecting' ? `正在自动重连（第 ${tunnel.reconnectAttempt || 1}${tunnel.maxReconnectAttempts ? `/${tunnel.maxReconnectAttempts}` : ''} 次）…`
      : '原生隧道未启动';
  for (const [cls, text] of [
    [tunnelDot, tunnelText],
    [goodServers ? 'ok' : (servers.some(x => x.state === 'error') ? 'bad' : ''), `MCP 已连接 ${goodServers}/${servers.length}`],
    ['', tunnel.progressiveDiscoveryActive
      ? `暴露 ${tunnel.exposedToolCount ?? 0} / 启用 ${tunnel.totalEnabledToolCount ?? 0}（渐进发现）`
      : `可用工具 ${mcp.totalTools ?? (data.tools || []).filter(t => !t.disabled).length}`],
  ]) { const item = el('span'); item.append(el('i', `dot ${cls}`), el('span', '', text)); line.append(item); }
  s.append(line);
  const err = servers.find(x => x.lastError)?.lastError;
  if (err) s.append(el('div', 'error', err));
  return s;
}
function renderNativeTunnel(data) {
  const tunnel = data.tunnelStatus || {};
  const cfg = data.config?.nativeTunnel || {};
  const running = tunnel.state === 'running';
  const starting = tunnel.state === 'starting';
  const reconnecting = tunnel.state === 'reconnecting';
  const visibleError = tunnel.lastError && tunnel.lastError !== state.dismissedTunnelError ? tunnel.lastError : '';
  const effectiveErrorState = tunnel.state === 'error' && Boolean(visibleError);
  const providerNames = {
    'cloudflare-quick': 'Cloudflare 快捷隧道',
    'cloudflare-named': 'Cloudflare 命名隧道',
    ngrok: 'ngrok',
    tailscale: 'Tailscale Funnel',
  };
  const selectedProvider = cfg.provider || 'cloudflare-quick';
  const activeProvider = tunnel.activeProvider || tunnel.provider || selectedProvider;
  const s = section('官方原生 MCP 隧道', running ? 'tunnel-active' : '');
  const statusRow = el('div', 'statusline');
  const dotCls = running ? 'ok' : starting || reconnecting ? 'busy' : effectiveErrorState ? 'bad' : '';
  const labelText = running
    ? `已就绪 · 请求 ${tunnel.requestCount || 0} 次 · 工具调用 ${tunnel.toolCallCount || 0} 次`
    : reconnecting
      ? `正在自动重连（第 ${tunnel.reconnectAttempt || 1}${tunnel.maxReconnectAttempts ? `/${tunnel.maxReconnectAttempts}` : ''} 次）…`
      : starting
      ? '正在建立公网 HTTPS 隧道…'
      : effectiveErrorState
        ? '隧道启动失败'
        : '未启动（启动后可将工作区与外接 MCP 直接接入 Gemini 官方关联应用）';
  const statusItem = el('span');
  statusItem.append(el('i', `dot ${dotCls}`), el('span', '', labelText));
  statusRow.append(statusItem);
  if (running) {
    statusRow.append(el('span', 'server-meta', `当前运行通道：${providerNames[activeProvider] || activeProvider}`));
  }
  const providersAvailable = tunnel.providersAvailable || {};
  const selectedAvailable = providersAvailable[selectedProvider] === true;
  statusRow.append(el('span', 'server-meta',
    `已选通道客户端：${selectedAvailable ? '已检测到' : '未检测到'} · ${providerNames[selectedProvider] || selectedProvider}`));
  s.append(statusRow);

  if (tunnel.maskedPublicMcpUrl) {
    const urlBox = el('div', 'tunnel-url', tunnel.maskedPublicMcpUrl);
    urlBox.title = '密钥已自动打码防截屏泄露，请点击「复制 MCP 网址」获取完整链接';
    s.append(urlBox);
  }
  if (visibleError) {
    s.append(el('div', 'error', visibleError));
  }

  const actions = el('div', 'toolbar');
  if (running || starting || reconnecting) {
    actions.append(button('停止隧道', () => void act('停止隧道', '/api/tunnel/stop', {}), 'danger'));
  } else {
    const startBtn = button('启动原生 MCP 隧道', async () => {
      state.dismissedTunnelError = '';
      startBtn.disabled = true;
      notify('正在建立公网 HTTPS 隧道，请稍候…');
      try { await act('启动隧道', '/api/tunnel/start', {}); }
      finally { startBtn.disabled = false; }
    }, 'primary');
    actions.append(startBtn);
  }

  const copyBtn = button('复制 MCP 网址', async () => {
    try {
      const res = await api('/api/tunnel/connect-url', {});
      await navigator.clipboard.writeText(res.url);
      notify('已复制完整 MCP 网址，请粘贴到 Gemini「关联应用 → + 自定义」弹窗（OAuth 留空）');
    } catch (e) {
      notify(`复制失败：${e.message}`, true);
    }
  });
  copyBtn.disabled = !tunnel.hasUrl;
  actions.append(copyBtn);
  actions.append(button('重置密钥', () => void act('重置隧道密钥', '/api/tunnel/rotate-token', {})));
  s.append(actions);

  const providerOptions = [
    ['cloudflare-quick', 'Cloudflare 快捷隧道', '免登录 · 随机域名'],
    ['cloudflare-named', 'Cloudflare 命名隧道', '固定域名 · 推荐'],
    ['ngrok', 'ngrok', '支持免费固定域名'],
    ['tailscale', 'Tailscale Funnel', '端到端加密 · 固定域名'],
  ];
  const currentOption = providerOptions.find(([val]) => val === selectedProvider) || providerOptions[0];
  const providerWrap = el('div', 'provider-picker');
  providerWrap.dataset.open = String(state.providerMenuOpen);
  providerWrap.append(el('div', 'provider-label', '隧道通道'));

  const trigger = el('button', 'provider-trigger');
  trigger.type = 'button';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', String(state.providerMenuOpen));
  const triggerMain = el('div', 'provider-trigger-main');
  triggerMain.append(el('strong', '', currentOption[1]), el('small', '', currentOption[2]));
  const triggerSide = el('div', 'provider-trigger-side');
  const triggerBadge = el('span', `provider-state ${selectedAvailable ? 'ok' : ''}`, selectedAvailable ? '已检测' : '未安装');
  triggerSide.append(triggerBadge, el('span', 'provider-arrow', '▾'));
  trigger.append(triggerMain, triggerSide);

  const menu = el('div', 'provider-menu');
  menu.setAttribute('role', 'listbox');
  menu.hidden = !state.providerMenuOpen;

  const setMenuOpen = (open) => {
    state.providerMenuOpen = Boolean(open);
    providerWrap.dataset.open = String(state.providerMenuOpen);
    trigger.setAttribute('aria-expanded', String(state.providerMenuOpen));
    menu.hidden = !state.providerMenuOpen;
  };
  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setMenuOpen(!state.providerMenuOpen);
  });

  for (const [val, title, desc] of providerOptions) {
    const available = providersAvailable[val] === true;
    const isSelected = val === selectedProvider;
    const item = el('button', `provider-option${isSelected ? ' selected' : ''}`);
    item.type = 'button';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(isSelected));
    const itemMain = el('div', 'provider-option-main');
    itemMain.append(el('strong', '', title), el('small', '', desc));
    const itemRight = el('div', 'provider-option-right');
    itemRight.append(el('span', `provider-state ${available ? 'ok' : ''}`, available ? '已检测' : '未安装'));
    if (isSelected) itemRight.append(el('span', 'provider-check', '✓'));
    item.append(itemMain, itemRight);
    item.addEventListener('click', async () => {
      setMenuOpen(false);
      if (val === selectedProvider) return;
      state.dismissedTunnelError = tunnel.lastError || '';
      notify('');
      try {
        await api('/api/config', { nativeTunnel: { provider: val } });
        state.dirty = false;
        notify(`已切换为 ${title}`);
        await load();
      } catch (e) { notify(`切换隧道通道失败：${e.message}`, true); }
    });
    menu.append(item);
  }
  providerWrap.append(trigger, menu);

  const downloadTool = selectedProvider === 'cloudflare-quick' || selectedProvider === 'cloudflare-named'
    ? 'cloudflared'
    : selectedProvider === 'ngrok'
      ? 'ngrok'
      : '';
  const dl = downloadTool ? (tunnel.downloads?.[downloadTool] || null) : null;
  const formatMb = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  const triggerDownload = async (toolName) => {
    try {
      notify(`开始从官方源下载 ${toolName}，请稍候…`);
      await api('/api/tunnel/download', { tool: toolName });
      await load();
    } catch (e) {
      notify(`下载 ${toolName} 失败：${e.message}`, true);
    }
  };
  let downloadBar = null;
  if (downloadTool && (!selectedAvailable || dl)) {
    downloadBar = el('div', `download-bar${dl?.state === 'error' ? ' is-error' : dl?.state === 'done' && selectedAvailable ? ' is-done' : ''}`);
    const info = el('div', 'download-info');
    if (dl?.state === 'downloading') {
      const text = dl.stage === 'extracting'
        ? `正在解压 ${downloadTool}.exe…`
        : dl.totalBytes > 0
          ? `正在下载 ${downloadTool}… ${dl.percent ?? 0}% (${formatMb(dl.downloadedBytes)} / ${formatMb(dl.totalBytes)})`
          : dl.downloadedBytes > 0
            ? `正在下载 ${downloadTool}… ${formatMb(dl.downloadedBytes)}`
            : `正在连接官方源下载 ${downloadTool}…`;
      info.append(el('div', 'download-text', text));
      const track = el('div', 'download-track');
      const fill = el('div', `download-fill${dl.percent == null ? ' indeterminate' : ''}`);
      if (dl.percent != null) fill.style.width = `${dl.percent}%`;
      track.append(fill);
      info.append(track);
      downloadBar.append(info, button('取消', () => void act(`取消下载 ${downloadTool}`, '/api/tunnel/download/cancel', { tool: downloadTool })));
    } else if (dl?.state === 'error') {
      info.append(el('div', 'download-text', dl.error || `${downloadTool} 下载失败`));
      downloadBar.append(info, button('重试下载', () => void triggerDownload(downloadTool), 'primary'));
    } else if (!selectedAvailable) {
      info.append(el('div', 'download-text', `未检测到 ${downloadTool}，可一键从官方源下载到本机配置目录 bin\\${downloadTool}.exe`));
      downloadBar.append(info, button(`一键下载 ${downloadTool}`, () => void triggerDownload(downloadTool), 'primary'));
    } else if (dl?.state === 'done') {
      info.append(el('div', 'download-text', `已下载 ${downloadTool}.exe 到本机配置目录，现在可直接启动隧道`));
      downloadBar.append(info);
    }
  }

  const form = el('form', 'native-tunnel-form');
  form.dataset.role = 'native-tunnel-form';
  if (selectedProvider === 'cloudflare-quick') {
    form.append(el('div', 'hint', '免登录随机域名；若共享代理 IP 触发 429，可切换其余三种固定域名通道。'));
  } else if (selectedProvider === 'cloudflare-named') {
    form.classList.add('grid');
    form.append(field('公网域名（HTTPS）', 'cloudflarePublicUrl', cfg.cloudflarePublicUrl || ''));
    const tokenLabel = field('Cloudflare Tunnel Token', 'cloudflareTunnelToken', '', 'password');
    const tokenInput = tokenLabel.querySelector('input');
    if (cfg.hasCloudflareTunnelToken) tokenInput.placeholder = '已保存，留空保留原 Token';
    form.append(tokenLabel);
    if (cfg.hasCloudflareTunnelToken) {
      const clearLabel = el('label', 'check');
      const clear = el('input'); clear.type = 'checkbox'; clear.name = 'clearCloudflareTunnelToken';
      clearLabel.append(clear, el('span', '', '清除 Token')); form.append(clearLabel);
    }
    form.append(field('本机固定端口', 'localPort', cfg.localPort || 8765, 'number'));
    form.append(el('div', 'hint wide', `在 Cloudflare 隧道的 Published application / Public Hostname 指向 http://127.0.0.1:${cfg.localPort || 8765}`));
  } else if (selectedProvider === 'ngrok') {
    form.classList.add('grid');
    const tokenLabel = field('ngrok Authtoken', 'ngrokAuthToken', '', 'password');
    const tokenInput = tokenLabel.querySelector('input');
    if (cfg.hasNgrokAuthToken) tokenInput.placeholder = '已保存，留空保留原 Token';
    form.append(tokenLabel);
    if (cfg.hasNgrokAuthToken) {
      const clearLabel = el('label', 'check');
      const clear = el('input'); clear.type = 'checkbox'; clear.name = 'clearNgrokAuthToken';
      clearLabel.append(clear, el('span', '', '清除 Token')); form.append(clearLabel);
    }
    const domain = field('固定静态域名（可选）', 'ngrokDomain', cfg.ngrokDomain || '');
    domain.querySelector('input').placeholder = '例如 xxx.ngrok-free.app（留空使用随机域名）';
    form.append(domain);
  } else if (selectedProvider === 'tailscale') {
    form.append(el('div', 'hint', tunnel.tailscaleAvailable
      ? '固定使用 https://<设备>.ts.net，首次需在 Tailscale 后台开启 MagicDNS 与 Funnel。'
      : '请先安装并登录 Tailscale Windows 客户端。'));
  }
  const reconnectLabel = el('label', 'check');
  const reconnectCheck = el('input');
  reconnectCheck.type = 'checkbox';
  reconnectCheck.name = 'autoReconnect';
  reconnectCheck.checked = cfg.autoReconnect !== false;
  reconnectLabel.append(reconnectCheck, el('span', '', '断线自动重连'));
  form.append(reconnectLabel, field('最大重连次数（0=不限）', 'maxReconnectAttempts', cfg.maxReconnectAttempts ?? 10, 'number'));
  {
    const message = el('div', 'msg wide');
    const actionsRow = el('div', 'actions wide');
    actionsRow.append(button('保存隧道配置', async () => {
      const values = Object.fromEntries(new FormData(form));
      const nativeTunnel = {
        provider: selectedProvider,
        autoReconnect: reconnectCheck.checked,
        maxReconnectAttempts: Number(values.maxReconnectAttempts),
      };
      if (selectedProvider === 'cloudflare-named') {
        nativeTunnel.cloudflarePublicUrl = String(values.cloudflarePublicUrl || '').trim();
        nativeTunnel.localPort = Number(values.localPort) || 8765;
        if (String(values.cloudflareTunnelToken || '').trim()) nativeTunnel.cloudflareTunnelToken = String(values.cloudflareTunnelToken).trim();
      } else if (selectedProvider === 'ngrok') {
        nativeTunnel.ngrokDomain = String(values.ngrokDomain || '').trim();
        if (String(values.ngrokAuthToken || '').trim()) nativeTunnel.ngrokAuthToken = String(values.ngrokAuthToken).trim();
      }
      if (values.clearCloudflareTunnelToken) nativeTunnel.clearCloudflareTunnelToken = true;
      if (values.clearNgrokAuthToken) nativeTunnel.clearNgrokAuthToken = true;
      const patch = { nativeTunnel };
      try {
        await api('/api/config', patch);
        message.textContent = '隧道配置已保存';
        notify('隧道配置已保存');
        state.dirty = false;
        await load();
      } catch (e) { message.textContent = `保存失败：${e.message}`; message.dataset.error = 'true'; notify(`保存隧道配置失败：${e.message}`, true); }
    }, 'primary'), message);
    form.append(actionsRow);
  }
  form.addEventListener('input', () => { state.dirty = true; });
  form.addEventListener('change', () => { state.dirty = true; });

  const autoLabel = el('label', 'check');
  const autoCheck = el('input');
  autoCheck.type = 'checkbox';
  autoCheck.checked = Boolean(cfg.autoStart);
  autoCheck.addEventListener('change', () => void act('隧道自启设置', '/api/config', { nativeTunnel: { autoStart: autoCheck.checked } }));
  autoLabel.append(autoCheck, el('span', '', '启动插件时自动开启原生 MCP 隧道'));

  const namedPort = cfg.localPort || 8765;
  const guides = {
    'cloudflare-quick': {
      title: 'Cloudflare 快捷隧道 · 配置步骤与直连',
      links: [
        ['cloudflared 下载页', 'https://github.com/cloudflare/cloudflared/releases'],
        ['Gemini 关联应用', 'https://gemini.google.com/customize/connectors', true],
      ],
      steps: [
        '无需注册账号；若未检测到 cloudflared，可直接点击上方「一键下载 cloudflared」自动安装到本机配置目录。',
        '直接点击上方「启动原生 MCP 隧道」，等待状态变绿。',
        '点击「复制 MCP 网址」，打开 Gemini「关联应用 → + 自定义」，粘贴网址（OAuth 留空）点「下一步」。',
        '说明：每次重启隧道域名会变化；若共享代理出口 IP 触发 429 限流，请切换其余三种固定域名通道。',
      ],
    },
    'cloudflare-named': {
      title: 'Cloudflare 命名隧道 · 配置步骤与直连',
      links: [
        ['Cloudflare 控制台（联网 → Tunnels）', 'https://dash.cloudflare.com'],
        ['Gemini 关联应用', 'https://gemini.google.com/customize/connectors', true],
      ],
      steps: [
        '打开 Cloudflare 主控制台，确保已有域名托管在当前账号下。',
        '在左侧点击「联网 → Tunnels」→ Create a tunnel → 选 Cloudflared → 复制安装命令中 --token 后面的长字符串。',
        `在隧道的 Routes / Public Hostname 里添加已发布应用（Published application / Public Hostname）：填写子域名（如 mcp.你的域名.com），Service Type 选 HTTP，URL 填 127.0.0.1:${namedPort} 并保存。`,
        `回到本插件填写公网域名（https://mcp.你的域名.com）、粘贴 Tunnel Token、保持本机端口为 ${namedPort}，点击「保存隧道配置」后「启动原生 MCP 隧道」。`,
        '点「复制 MCP 网址」粘贴到 Gemini「关联应用 → + 自定义」（OAuth 留空）点「下一步」，之后重启无需改链接。',
      ],
    },
    ngrok: {
      title: 'ngrok · 配置步骤与直连（免费送 1 个固定域名）',
      links: [
        ['ngrok Windows 下载', 'https://ngrok.com/download/windows'],
        ['获取 Authtoken', 'https://dashboard.ngrok.com/get-started/your-authtoken'],
        ['领取免费固定域名', 'https://dashboard.ngrok.com/domains'],
        ['Gemini 关联应用', 'https://gemini.google.com/customize/connectors', true],
      ],
      steps: [
        '未安装时直接点击上方「一键下载 ngrok」自动下载并解压到本机配置目录（也可手动下载或执行 winget install ngrok.ngrok）。',
        '登录 ngrok 控制台，打开「获取 Authtoken」页面复制你的令牌。',
        '打开「领取免费固定域名」页面点 New Domain，免费领取 1 个固定域名（如 xxx.ngrok-free.app；留空则使用随机域名）。',
        '回到本插件填入 Authtoken 与固定静态域名，点击「保存隧道配置」→「启动原生 MCP 隧道」。',
        '点「复制 MCP 网址」粘贴到 Gemini「关联应用 → + 自定义」（OAuth 留空）点「下一步」（免费版额度：2 万次请求/月、1 GB 流量/月）。',
      ],
    },
    tailscale: {
      title: 'Tailscale Funnel · 配置步骤与直连（端到端加密）',
      links: [
        ['Tailscale Windows 下载', 'https://tailscale.com/download/windows'],
        ['开启 MagicDNS / HTTPS', 'https://login.tailscale.com/admin/dns'],
        ['设备管理', 'https://login.tailscale.com/admin/machines'],
        ['Gemini 关联应用', 'https://gemini.google.com/customize/connectors', true],
      ],
      steps: [
        '下载安装 Tailscale Windows 客户端，在右下角托盘登录 Google / GitHub 账号。',
        '打开「开启 MagicDNS / HTTPS」页面，开启 MagicDNS 并启用 HTTPS Certificates。',
        '回到本插件直接点击「启动原生 MCP 隧道」（首次开启 Funnel 若报错给出授权链接，点开同意后再点一次启动即可）。',
        '点「复制 MCP 网址」粘贴到 Gemini「关联应用 → + 自定义」（OAuth 留空）点「下一步」，之后固定使用 https://<设备>.ts.net。',
        '代理提示：与 Clash 共用建议使用系统代理模式；若开 TUN 模式，请将 100.64.0.0/10 与 *.ts.net 加入绕过列表。',
      ],
    },
  };
  const activeGuide = guides[selectedProvider] || guides['cloudflare-quick'];
  const guideBox = makeDetails('tunnel-guide', activeGuide.title);
  guideBox.className = 'tunnel-guide';
  const linkBar = el('div', 'guide-links');
  if (downloadTool && selectedAvailable && dl?.state !== 'downloading') {
    linkBar.append(button(`重新下载 / 更新 ${downloadTool}`, () => void triggerDownload(downloadTool), 'guide-chip'));
  }
  for (const [label, href, inAuxPane] of activeGuide.links) {
    if (inAuxPane) {
      linkBar.append(button(label, () => openBrowser(href), 'guide-chip'));
    } else {
      const a = el('a', 'guide-chip', `${label} ↗`);
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      linkBar.append(a);
    }
  }
  const list = el('ol', 'guide-steps');
  for (const stepText of activeGuide.steps) {
    list.append(el('li', '', stepText));
  }
  guideBox.append(linkBar, list);

  if (downloadBar) s.append(providerWrap, downloadBar, form, autoLabel, guideBox);
  else s.append(providerWrap, form, autoLabel, guideBox);
  return s;
}
function field(labelText, name, value = '', type = 'text') {
  const label = el('label', '', labelText), input = el('input'); input.name = name; input.type = type;
  if (value !== undefined && value !== null) input.value = String(value);
  label.append(input); return label;
}
function renderServerForm(data, current = null) {
  const box = el('div', 'formbox'); const form = el('form', 'grid');
  const transport = el('select'); transport.name = 'transport';
  for (const [v, t] of [['streamable-http', 'HTTP'], ['sse', 'SSE'], ['stdio', 'stdio']]) { const o = el('option', '', t); o.value = v; transport.append(o); }
  transport.value = current?.transport || 'streamable-http';
  const name = field('名称', 'name', current?.name || '');
  const id = field('ID', 'id', current?.id || '');
  const transportLabel = el('label', '', '传输协议'); transportLabel.append(transport);
  const timeout = field('超时（毫秒）', 'timeoutMs', current?.timeoutMs || data.config?.defaultTimeoutMs || 30000, 'number');
  const dynamic = el('div', 'wide grid');
  const url = field('URL', 'url', current?.url || '');
  const headers = field('Headers（JSON）', 'headers', JSON.stringify(current?.headers || {}, null, 2));
  headers.querySelector('input').remove(); const hta = el('textarea'); hta.name = 'headers'; hta.value = JSON.stringify(current?.headers || {}, null, 2); headers.append(hta);
  const command = field('Command', 'command', current?.command || '');
  const args = field('Args（JSON 数组）', 'args', JSON.stringify(current?.args || []));
  const cwd = field('工作目录 cwd', 'cwd', current?.cwd || '');
  const env = field('环境变量 env（JSON）', 'env', JSON.stringify(current?.env || {}));
  for (const x of [url, headers, command, args, cwd, env]) x.classList.add('wide');
  const updateTransport = () => { dynamic.replaceChildren(); dynamic.append(...(transport.value === 'stdio' ? [command, args, cwd, env] : [url, headers])); };
  transport.addEventListener('change', updateTransport); updateTransport();
  form.append(name, id, transportLabel, timeout, dynamic);
  form.addEventListener('input', () => { state.dirty = true; });
  form.addEventListener('change', () => { state.dirty = true; });
  const message = el('div', 'msg wide'); const actions = el('div', 'actions wide');
  const read = () => {
    const raw = Object.fromEntries(new FormData(form));
    const server = { id: raw.id.trim(), name: raw.name.trim(), transport: raw.transport, timeoutMs: Number(raw.timeoutMs) };
    if (raw.transport === 'stdio') Object.assign(server, { command: raw.command.trim(), args: JSON.parse(raw.args || '[]'), cwd: raw.cwd.trim(), env: JSON.parse(raw.env || '{}') });
    else Object.assign(server, { url: raw.url.trim(), headers: JSON.parse(raw.headers || '{}') });
    if (!server.id || !server.name) throw new Error('ID 和名称不能为空');
    return server;
  };
  actions.append(button('测试连接', async () => {
    try { const r = await api('/api/mcp/test', { server: read() }); message.textContent = `连接成功，发现 ${(r.tools || []).length} 个工具`; }
    catch (e) { message.textContent = `测试失败：${e.message}`; message.dataset.error = 'true'; }
  }));
  const save = button('保存服务', async () => {
    try {
      const server = read(); const all = [...(data.config?.servers || [])];
      const index = all.findIndex(x => x.id === current?.id || x.id === server.id);
      if (index < 0) all.push(server); else all[index] = { ...all[index], ...server };
      await api('/api/config', { servers: all }); state.editorId = null; state.dirty = false; notify('服务已保存'); await load();
    } catch (e) { message.textContent = `无法保存：${e.message}`; message.dataset.error = 'true'; }
  }, 'primary');
  actions.append(save, button('取消', () => { state.editorId = null; state.dirty = false; render(state.value); }));
  form.append(message, actions); box.append(form); return box;
}
function renderBuiltinWorkspace(data) {
  const bw = data.config?.builtinWorkspace || { enabled: true, followHostWorkspace: true, roots: [], allowRunCommand: true };
  const s = section('内置本地工作区（开箱即用）');
  const form = el('form', 'grid');
  form.dataset.role = 'builtin-workspace';
  const effective = data.effectiveWorkspaceRoots || [];
  const hostRoots = data.hostWorkspaceRoots || [];
  const summary = el('div', 'wide server-meta',
    effective.length
      ? `当前生效目录：${effective.join(' ； ')}`
      : '当前未检测到生效目录（请打开项目会话，或在下方填写要授权的本地目录）');
  form.append(summary);
  if (hostRoots.length) {
    form.append(el('div', 'wide server-meta', `Antigravity 当前工作区：${hostRoots.join(' ； ')}`));
  }
  for (const [key, label] of [
    ['enabled', '启用内置本地代码工具（读/搜/改/Git）'],
    ['followHostWorkspace', '自动跟随当前 Antigravity 工作区'],
    ['allowRunCommand', '允许受控本地命令及 AI CLI 委派工具（run_command / command_* / gb_delegate）'],
  ]) {
    const l = el('label', 'check wide');
    const i = el('input'); i.type = 'checkbox'; i.name = key; i.checked = bw[key] !== false;
    l.append(i, el('span', '', label)); form.append(l);
  }
  const rootsLabel = el('label', 'wide', '额外授权目录（每行一个绝对路径，可留空自动跟随当前工作区）');
  const rootsArea = el('textarea'); rootsArea.name = 'roots'; rootsArea.rows = 3;
  rootsArea.placeholder = '例如：\nC:\\Projects\\my-app\nD:\\Workspaces\\demo';
  rootsArea.value = (bw.roots || []).join('\n');
  rootsLabel.append(rootsArea);
  form.append(rootsLabel);
  form.append(el('div', 'hint wide', '内置工具共 18 个。输入 /gb-agy、/gb-codex、/gb-claude、/gb-dsh 或 /gb-grok 时，直接调用 gb_delegate 并设置对应 target。'));
  const msg = el('div', 'msg wide'), actions = el('div', 'actions wide');
  actions.append(button('保存工作区设置', async () => {
    const roots = rootsArea.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const patch = {
      builtinWorkspace: {
        enabled: form.elements.namedItem('enabled').checked,
        followHostWorkspace: form.elements.namedItem('followHostWorkspace').checked,
        allowRunCommand: form.elements.namedItem('allowRunCommand').checked,
        roots,
      },
    };
    try { await api('/api/config', patch); msg.textContent = '工作区设置已保存'; notify('工作区设置已保存'); state.dirty = false; await load(); }
    catch (e) { msg.textContent = `保存失败：${e.message}`; msg.dataset.error = 'true'; notify(`保存工作区设置失败：${e.message}`, true); }
  }, 'primary'), msg);
  form.append(actions);
  form.addEventListener('input', () => { state.dirty = true; });
  form.addEventListener('change', () => { state.dirty = true; });
  s.append(form);
  return s;
}
function renderServers(data) {
  const s = section('外接 MCP 服务（聚合暴露到原生隧道）');
  const bar = el('div', 'toolbar');
  bar.append(button('+ 添加通用 MCP', () => { state.editorId = '__new__'; state.dirty = false; render(state.value); }));
  bar.append(button('导入 mcpServers JSON', () => {
    state.openDetails.add('import-json');
    const box = document.querySelector('#import-json');
    if (box) { box.open = true; box.scrollIntoView({ block: 'nearest' }); }
  }));
  bar.append(button('全部刷新', () => void act('MCP 刷新', '/api/mcp/refresh', {})));
  s.append(bar);
  const servers = data.config?.servers || [];
  if (!servers.length) s.append(el('div', 'empty', '尚未配置外接 MCP（默认已内置 18 个本地工作区工具）'));
  for (const server of servers) {
    const card = el('article', 'card'), head = el('div', 'card-head');
    const title = el('div', 'server-title'); title.append(el('strong', '', server.name || server.id), el('small', '', server.id));
    const status = (data.mcpStatus?.servers || []).find(x => x.id === server.id);
    const dot = el('i', `dot ${status?.state === 'connected' ? 'ok' : status?.state === 'error' ? 'bad' : status?.state === 'connecting' ? 'busy' : ''}`);
    head.append(dot, title, el('span', 'badge', ({ 'streamable-http': 'HTTP', sse: 'SSE', stdio: 'stdio' })[server.transport] || server.transport || 'MCP'));
    card.append(head);
    card.append(el('div', 'server-meta', `${status?.state || (server.enabled === false ? 'disabled' : '未连接')} · ${status?.toolCount || 0} 个工具`));
    if (status?.lastError) card.append(el('div', 'error', status.lastError));
    const actions = el('div', 'actions');
    const enabled = button(server.enabled === false ? '启用' : '停用', async () => {
      const all = servers.map(x => x.id === server.id ? { ...x, enabled: x.enabled === false } : x);
      try { await api('/api/config', { servers: all }); await load(); } catch (e) { notify(e.message, true); }
    });
    actions.append(enabled, button('编辑', () => { state.editorId = server.id; state.dirty = false; render(state.value); }));
    actions.append(button('测试', async () => { try { const r = await api('/api/mcp/test', { server }); notify(`测试成功：${(r.tools || []).length} 个工具`); } catch (e) { notify(e.message, true); } }));
    actions.append(button('重连', () => void act('Server 重连', '/api/mcp/refresh', { serverId: server.id })));
    actions.append(button('删除', async () => {
      const all = servers.filter(x => x.id !== server.id);
      try { await api('/api/config', { servers: all }); notify('Server 已删除'); await load(); } catch (e) { notify(e.message, true); }
    }, 'danger'));
    card.append(actions);
    if (state.editorId === server.id) card.append(renderServerForm(data, server));
    s.append(card);
  }
  if (state.editorId === '__new__') s.append(renderServerForm(data));
  const details = makeDetails('import-json', '导入 mcpServers JSON');
  const area = el('textarea'); area.placeholder = '{"mcpServers":{"example":{"command":"...","args":[]}}}'; area.setAttribute('aria-label', 'mcpServers JSON');
  area.addEventListener('input', () => { state.dirty = true; });
  const msg = el('div', 'msg'), importButton = button('导入', async () => {
    try { await api('/api/mcp/import', { rawJson: area.value }); msg.textContent = '导入成功'; state.dirty = false; await load(); }
    catch (e) { msg.textContent = `导入失败：${e.message}`; msg.dataset.error = 'true'; }
  }, 'primary');
  details.append(area, importButton, msg); s.append(details); return s;
}
function formatShortcutsHint(info) {
  if (!info) return '正在检测桌面与开始菜单中的 Antigravity 快捷方式…';
  if (info.supported === false) return '仅 Windows 支持自动修改快捷方式启动参数。';
  const items = Array.isArray(info.items) ? info.items : [];
  if (!items.length) return '未在桌面或开始菜单检测到 Antigravity 快捷方式（可先创建快捷方式后刷新）。';
  const locations = [...new Set(items.map(x => x.location).filter(Boolean))].join('、');
  const enabledCount = items.filter(x => x.enabled).length;
  const statusText = enabledCount === items.length
    ? '已全部写入 --remote-debugging-port=0'
    : (enabledCount > 0 ? `部分已写入（${enabledCount}/${items.length}）` : '尚未写入启动参数');
  return `已检测到 ${items.length} 个快捷方式（${locations}）：${statusText}。切换后重启 Antigravity 生效。`;
}
async function refreshShortcuts(silent = true) {
  if (state.shortcutsLoading) return;
  state.shortcutsLoading = true;
  try {
    state.shortcuts = await api('/api/shortcuts');
    if (state.value && !state.dirty && !state.providerMenuOpen) render(state.value);
  } catch (e) {
    if (!silent) notify(`检测快捷方式失败：${e.message}`, true);
  } finally {
    state.shortcutsLoading = false;
  }
}
function renderRuntimeLimits(data) {
  const c = data.config || {};
  const details = makeDetails('runtime-limits', '运行限制与网关增强（顶栏快捷方式 / 脱敏 / 异步 / 渐进发现）');
  const shortcutBox = el('div', 'formbox');
  shortcutBox.style.borderTop = 'none';
  shortcutBox.style.paddingTop = '0';
  shortcutBox.style.marginTop = '0';
  shortcutBox.style.marginBottom = '10px';
  const scInfo = state.shortcuts;
  const scLabel = el('label', 'check wide');
  const scToggle = el('input');
  scToggle.type = 'checkbox';
  scToggle.checked = Boolean(scInfo?.allEnabled);
  scToggle.disabled = state.shortcutsLoading || scInfo?.supported === false || (Array.isArray(scInfo?.items) && scInfo.items.length === 0);
  const scHint = el('small', 'hint', formatShortcutsHint(scInfo));
  scLabel.append(scToggle, el('span', '', '为桌面与开始菜单 Antigravity 快捷方式开启顶栏调试参数（--remote-debugging-port=0）'));
  scToggle.addEventListener('change', async () => {
    const nextEnabled = scToggle.checked;
    scToggle.disabled = true;
    try {
      const res = await api('/api/shortcuts', { enabled: nextEnabled });
      state.shortcuts = res;
      scToggle.checked = Boolean(res.allEnabled);
      scHint.textContent = formatShortcutsHint(res);
      if (!res.items?.length) {
        notify('未检测到桌面或开始菜单中的 Antigravity 快捷方式', true);
      } else if (nextEnabled) {
        notify(`已为 ${res.items.length} 个 Antigravity 快捷方式启用顶栏参数，重启 Antigravity 后生效`);
      } else {
        notify(`已从 ${res.items.length} 个 Antigravity 快捷方式移除顶栏参数`);
      }
    } catch (e) {
      scToggle.checked = !nextEnabled;
      notify(`更新快捷方式失败：${e.message}`, true);
    } finally {
      scToggle.disabled = false;
    }
  });
  shortcutBox.append(scLabel, scHint);
  const form = el('form', 'grid');
  form.dataset.role = 'runtime-limits';
  const redactionLabel = el('label', 'check wide');
  const redaction = el('input'); redaction.type = 'checkbox'; redaction.name = 'redactionEnabled'; redaction.checked = c.outboundRedaction?.enabled !== false;
  redactionLabel.append(redaction, el('span', '', '出站敏感信息脱敏'));
  const asyncLabel = el('label', 'check wide');
  const asyncEnabled = el('input'); asyncEnabled.type = 'checkbox'; asyncEnabled.name = 'asyncEnabled'; asyncEnabled.checked = c.asyncTasks?.enabled !== false;
  asyncLabel.append(asyncEnabled, el('span', '', '长任务自动转后台'));
  const discoveryLabel = el('label', '', '渐进式工具发现模式');
  const discoveryMode = el('select'); discoveryMode.name = 'discoveryMode';
  for (const [value, label] of [['auto', '自动按阈值'], ['direct', '始终全量'], ['progressive', '始终渐进']]) {
    const option = el('option', '', label); option.value = value; discoveryMode.append(option);
  }
  discoveryMode.value = c.toolDiscovery?.mode || 'auto'; discoveryLabel.append(discoveryMode);
  const keepBuiltinLabel = el('label', 'check wide');
  const keepBuiltin = el('input'); keepBuiltin.type = 'checkbox'; keepBuiltin.name = 'keepBuiltinDirect'; keepBuiltin.checked = c.toolDiscovery?.keepBuiltinDirect !== false;
  keepBuiltinLabel.append(keepBuiltin, el('span', '', '渐进发现时保留内置工作区工具直连'));
  form.append(
    field('单次调用超时（秒）', 'timeoutSeconds', Math.round((c.defaultTimeoutMs || 180000) / 1000), 'number'),
    field('单次输出截断字符数', 'maxOutputChars', c.maxOutputChars ?? 16000, 'number'),
    redactionLabel,
    asyncLabel,
    field('自动转后台阈值（秒，0=仅手动）', 'autoAsyncSeconds', (c.asyncTasks?.autoAsyncAfterMs ?? 25000) / 1000, 'number'),
    discoveryLabel,
    field('自动触发阈值（工具数）', 'autoThreshold', c.toolDiscovery?.autoThreshold ?? 24, 'number'),
    keepBuiltinLabel,
  );
  const msg = el('div', 'msg wide'), actions = el('div', 'actions wide');
  actions.append(button('保存设置', async () => {
    const values = Object.fromEntries(new FormData(form));
    const patch = {
      defaultTimeoutMs: Number(values.timeoutSeconds) * 1000,
      maxOutputChars: Number(values.maxOutputChars),
      outboundRedaction: { enabled: redaction.checked },
      asyncTasks: {
        enabled: asyncEnabled.checked,
        autoAsyncAfterMs: Number(values.autoAsyncSeconds) * 1000,
        maxTasks: c.asyncTasks?.maxTasks ?? 50,
      },
      toolDiscovery: {
        mode: discoveryMode.value,
        autoThreshold: Number(values.autoThreshold),
        keepBuiltinDirect: keepBuiltin.checked,
      },
    };
    try { await api('/api/config', patch); msg.textContent = '设置已保存'; notify('运行限制与网关设置已保存'); state.dirty = false; await load(); }
    catch (e) { msg.textContent = `保存失败：${e.message}`; msg.dataset.error = 'true'; notify(`保存限制失败：${e.message}`, true); }
  }, 'primary'), msg);
  form.append(actions);
  form.addEventListener('input', () => { state.dirty = true; });
  form.addEventListener('change', () => { state.dirty = true; });
  details.append(shortcutBox, form);
  return details;
}
function renderTools(data) {
  const details = makeDetails('tools-and-logs', `工具开关与实时日志 · ${data.tools?.length || 0} 个工具`);
  const groups = new Map();
  for (const tool of data.tools || []) { if (!groups.has(tool.serverId)) groups.set(tool.serverId, []); groups.get(tool.serverId).push(tool); }
  for (const [id, tools] of groups) {
    const group = el('div', 'tool-group'); group.append(el('h3', '', tools[0].serverName || id));
    for (const tool of tools) {
      const row = el('div', 'tool-row'), name = el('div', 'tool-name');
      name.append(el('strong', '', tool.name), el('span', 'badge', tool.readOnly ? '只读' : '写入'));
      const toggle = el('input'); toggle.type = 'checkbox'; toggle.checked = !tool.disabled; toggle.setAttribute('aria-label', `启用 ${tool.name}`);
      toggle.addEventListener('change', async () => {
        if (tool.serverId === 'workspace') {
          const bw = data.config?.builtinWorkspace || {};
          const disabledTools = new Set(bw.disabledTools || []);
          if (toggle.checked) disabledTools.delete(tool.name); else disabledTools.add(tool.name);
          try { await api('/api/config', { builtinWorkspace: { disabledTools: [...disabledTools] } }); await load(); } catch (e) { notify(e.message, true); }
          return;
        }
        const server = (data.config?.servers || []).find(x => x.id === tool.serverId); if (!server) return;
        const disabledTools = new Set(server.disabledTools || []);
        if (toggle.checked) disabledTools.delete(tool.name); else disabledTools.add(tool.name);
        const servers = data.config.servers.map(x => x.id === server.id ? { ...x, disabledTools: [...disabledTools] } : x);
        try { await api('/api/config', { servers }); await load(); } catch (e) { notify(e.message, true); }
      });
      row.append(name, toggle); group.append(row);
    }
    details.append(group);
  }
  const logs = el('div', 'tool-group'); logs.append(el('h3', '', '最近调用'));
  for (const log of (data.logs || []).slice(0, 30)) {
    const row = el('div', 'log-row'), info = el('div', 'log-info');
    const summary = `${log.status || ''} · ${log.durationMs ?? ''} ms · ${log.summary || log.error || ''}${log.redactedCount > 0 ? ` · 已脱敏 ${log.redactedCount} 处` : ''}`;
    info.append(el('strong', '', log.qualifiedName || log.callId), el('small', '', summary));
    row.append(info);
    if (log.status === 'running') row.append(button('取消', () => void act('调用取消', '/api/mcp/cancel', { callId: log.callId })));
    else row.append(button('复制输出', async () => {
      try { await navigator.clipboard.writeText(log.summary || log.error || ''); notify('已复制'); } catch { notify('复制失败，请检查剪贴板权限', true); }
    }));
    logs.append(row);
  }
  if (!(data.logs || []).length) logs.append(el('div', 'empty', '暂无调用记录'));
  if ((data.tasks || []).length) {
    const tasks = el('div', 'tool-group'); tasks.append(el('h3', '', '后台任务'));
    for (const task of data.tasks) {
      const row = el('div', 'log-row'), info = el('div', 'log-info');
      info.append(el('strong', '', task.qualifiedName || task.taskId));
      const duration = task.durationMs == null ? '运行中' : `${task.durationMs} ms`;
      info.append(el('small', '', `${task.status || ''} · ${duration}${task.error ? ` · ${task.error}` : ''}`));
      row.append(info);
      if (task.status === 'running') row.append(button('取消任务', () => void act('任务取消', '/api/mcp/task/cancel', { taskId: task.taskId })));
      tasks.append(row);
    }
    details.append(tasks);
  }
  details.append(logs); return details;
}
function render(data) {
  const activeSelect = document.activeElement?.tagName === 'SELECT';
  const keepTunnel = state.dirty || state.providerMenuOpen;
  const oldNativeTunnelPanel = keepTunnel ? [...root.children].find(x => x.querySelector?.('form[data-role="native-tunnel-form"]')) : null;
  const oldBuiltinPanel = state.dirty ? [...root.children].find(x => x.querySelector?.('form[data-role="builtin-workspace"]')) : null;
  const oldServerPanel = (state.dirty || activeSelect) ? [...root.children].find(x => x.querySelector?.('#import-json') || x.querySelector?.('.formbox')) : null;
  const oldLimitsPanel = (state.dirty || activeSelect) ? [...root.children].find(x => x.querySelector?.('form[data-role="runtime-limits"]')) : null;
  state.value = data;
  root.replaceChildren(
    renderHeader(data),
    oldNativeTunnelPanel || renderNativeTunnel(data),
    oldBuiltinPanel || renderBuiltinWorkspace(data),
    oldServerPanel || renderServers(data),
    oldLimitsPanel || renderRuntimeLimits(data),
    renderTools(data)
  );
}
function closeProviderMenuIfOutside(ev) {
  if (!state.providerMenuOpen) return;
  if (ev.type === 'keydown' && ev.key !== 'Escape') return;
  if (ev.type === 'click' && ev.target?.closest?.('.provider-picker')) return;
  state.providerMenuOpen = false;
  const picker = document.querySelector('.provider-picker');
  if (picker) {
    picker.dataset.open = 'false';
    picker.querySelector('.provider-trigger')?.setAttribute('aria-expanded', 'false');
    const menu = picker.querySelector('.provider-menu');
    if (menu) menu.hidden = true;
  }
}
document.addEventListener('click', closeProviderMenuIfOutside);
document.addEventListener('keydown', closeProviderMenuIfOutside);
function normalizePathForCompare(raw) {
  let s = String(raw || '').trim();
  if (/^file:\/\//i.test(s)) {
    try { s = decodeURIComponent(new URL(s).pathname); } catch {}
    if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  }
  return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}
function sameRootList(a = [], b = []) {
  const normA = [...new Set(a.map(normalizePathForCompare).filter(Boolean))];
  const normB = [...new Set(b.map(normalizePathForCompare).filter(Boolean))];
  if (normA.length !== normB.length) return false;
  return normA.every((v, idx) => v === normB[idx]);
}
function isPanelVisible() {
  return document.visibilityState !== 'hidden' && window.innerWidth > 0 && window.innerHeight > 0;
}
async function pushLocalWorkspace(force = false) {
  if (!Array.isArray(state.localWorkspaceUris)) return;
  if (!isPanelVisible() || state.syncingWorkspace) return;
  // 左侧栏独立全页视图无 conversationId 时不以空数组覆盖对话已同步的工作区
  if (!window.sidecar?.conversationId && state.localWorkspaceUris.length === 0) return;
  if (!force && state.value && sameRootList(state.localWorkspaceUris, state.value.hostWorkspaceRoots || [])) return;
  state.syncingWorkspace = true;
  try {
    const data = await api('/api/workspace/host-roots', { uris: state.localWorkspaceUris });
    if (!state.dirty && !state.providerMenuOpen) render(data);
  } catch {}
  finally { state.syncingWorkspace = false; }
}
function handleWorkspaceUpdate(uris) {
  if (!Array.isArray(uris)) return;
  state.localWorkspaceUris = [...uris];
  void pushLocalWorkspace(true);
}
if (window.sidecar?.getWorkspaceUris) {
  window.sidecar.getWorkspaceUris().then(handleWorkspaceUpdate).catch(() => {});
}
const offWorkspace = window.sidecar?.onWorkspaceChange?.(handleWorkspaceUpdate);
let wasVisible = isPanelVisible();
function checkVisibilityTransition() {
  const nowVisible = isPanelVisible();
  const becameVisible = !wasVisible && nowVisible;
  wasVisible = nowVisible;
  if (becameVisible) {
    void pushLocalWorkspace(true).then(() => { if (!state.dirty && !state.providerMenuOpen) return load(); });
  }
}
const onFocusVisible = () => {
  if (!isPanelVisible()) return;
  wasVisible = true;
  void pushLocalWorkspace(false);
};
document.addEventListener('visibilitychange', checkVisibilityTransition);
window.addEventListener('focus', onFocusVisible);
window.addEventListener('resize', checkVisibilityTransition);
const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(checkVisibilityTransition) : null;
resizeObserver?.observe(document.documentElement);
let fastPollTimer = null;
function scheduleFastPoll(data) {
  clearTimeout(fastPollTimer);
  fastPollTimer = null;
  const downloads = data?.tunnelStatus?.downloads || {};
  const active = Object.values(downloads).some((item) => item?.state === 'downloading');
  if (!active || !isPanelVisible()) return;
  fastPollTimer = setTimeout(() => {
    if (!isPanelVisible() || state.providerMenuOpen || document.activeElement?.tagName === 'SELECT') return;
    void load();
void refreshShortcuts(true);
  }, 800);
}
async function load() {
  if (state.polling) return; state.polling = true;
  try {
    const data = await api('/api/state');
    if (isPanelVisible() && Array.isArray(state.localWorkspaceUris) && !sameRootList(state.localWorkspaceUris, data.hostWorkspaceRoots || [])) {
      state.polling = false;
      await pushLocalWorkspace(true);
      return;
    }
    render(data);
    scheduleFastPoll(data);
  }
  catch (e) { notify(`无法读取插件状态：${e.message}`, true); }
  finally { state.polling = false; }
}
void load();
void refreshShortcuts(true);
const timer = setInterval(() => {
  checkVisibilityTransition();
  if (!isPanelVisible()) return;
  if (state.providerMenuOpen || document.activeElement?.tagName === 'SELECT') return;
  void load();
void refreshShortcuts(true);
}, 3000);
window.addEventListener('pagehide', () => {
  clearInterval(timer);
  clearTimeout(fastPollTimer);
  offWorkspace?.();
  resizeObserver?.disconnect();
  document.removeEventListener('visibilitychange', checkVisibilityTransition);
  window.removeEventListener('focus', onFocusVisible);
  window.removeEventListener('resize', checkVisibilityTransition);
  document.removeEventListener('click', closeProviderMenuIfOutside);
  document.removeEventListener('keydown', closeProviderMenuIfOutside);
}, { once: true });
})();
