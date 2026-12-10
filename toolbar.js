// 仅在本机 Hub 顶层文档的独立脚本环境中运行。
(() => {
  if (window !== window.top || location.protocol !== 'https:' ||
      !['localhost', '127.0.0.1'].includes(location.hostname)) return;
  const VERSION = '19';
  const TARGET_URL = 'https://gemini.google.com/';
  let autoOpeningId = '';
  const byId = id => `[data-testid="${id}"]`;
  const visible = id => [...document.querySelectorAll(byId(id))].filter(el => el.getClientRects().length);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  if (window.__gembridgeToolbar?.version === VERSION) {
    window.__gembridgeToolbar.mount();
    return;
  }
  window.__gembridgeToolbar?.observer.disconnect();

  function setInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function openDropdown(trigger, button, path, targetTestId = 'side-panel-plus-new-preview') {
    if (visible(targetTestId).length) return;
    trigger.focus();
    trigger.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true
    }));
    trigger.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, cancelable: true, button: 0, buttons: 0, pointerType: 'mouse', isPrimary: true
    }));
    for (let i = 0; i < 10 && !visible(targetTestId).length; i++) await sleep(40);
    if (!button.isConnected || location.pathname !== path) return;
    if (visible(targetTestId).length) return;
    trigger.click();
    for (let i = 0; i < 10 && !visible(targetTestId).length; i++) await sleep(40);
    if (!button.isConnected || location.pathname !== path) return;
    if (visible(targetTestId).length) return;
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
    trigger.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
  }

  function findEntry(anchor) {
    const scope = anchor.closest(byId('pane-titlebar-toolbar')) || anchor.parentElement;
    const scopedPlus = scope?.querySelector(byId('aux-panel-plus-dropdown-trigger'));
    if (scopedPlus && scopedPlus.getClientRects().length) return { kind: 'plus', el: scopedPlus };
    const searchList = visible('new-tab-search-input');
    if (searchList.length === 1) return { kind: 'newTab', el: searchList[0] };
    const plusList = visible('aux-panel-plus-dropdown-trigger');
    if (plusList.length === 1 && !searchList.length) return { kind: 'plus', el: plusList[0] };
    const newTabs = visible('side-panel-new-tab-button');
    if (newTabs.length === 1 && !searchList.length) return { kind: 'newTabButton', el: newTabs[0] };
    return null;
  }

  async function waitEntry(anchor, path, button) {
    let entry = findEntry(anchor);
    if (entry) return entry;
    // 辅助侧栏未展开时，先点击原生展开按钮，等待标签栏「＋」或新建标签搜索框出现。
    const toggle = visible('toggle-aux-sidebar')[0];
    if (!toggle) return null;
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    for (let i = 0; i < 80 && button.isConnected && location.pathname === path; i++) {
      await sleep(50);
      entry = findEntry(anchor);
      if (entry) return entry;
    }
    return null;
  }

  async function openInDedicatedConversation(button) {
    const cfg = window.__gembridgeSidecar;
    if (!cfg?.port || !cfg?.token) {
      button.title = '无法创建 GemBridge 会话：sidecar 连接不可用';
      return false;
    }
    const encodedProjectFromPath = location.pathname.match(/^\/p\/([^/]+)/)?.[1] || '';
    let projectFromPath = encodedProjectFromPath;
    try { projectFromPath = decodeURIComponent(encodedProjectFromPath); } catch {}
    const projectId = new URLSearchParams(location.search).get('project') || projectFromPath;
    const res = await fetch(`http://127.0.0.1:${cfg.port}/api/ensure-conversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-gembridge-token': cfg.token
      },
      body: JSON.stringify({ projectId })
    });
    if (!res.ok) {
      let detail = '';
      try {
        const data = await res.json();
        if (typeof data?.error === 'string') detail = data.error.slice(0, 120);
      } catch {}
      button.title = `无法创建 GemBridge 会话：sidecar 返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`;
      return false;
    }
    const data = await res.json();
    if (!data?.id) {
      button.title = '无法创建 GemBridge 会话：sidecar 未返回会话 ID';
      return false;
    }
    sessionStorage.setItem('gembridgeAutoOpen', data.id);
    const query = projectId ? `?project=${encodeURIComponent(projectId)}` : '';
    const targetUrl = `/c/${encodeURIComponent(data.id)}${query}`;
    button.title = '正在进入 GemBridge 会话…';
    // 优先点击宿主真实链接；没有链接时完整导航，避免把原页面上的侧栏开关误判为已切换。
    const targetPath = `/c/${encodeURIComponent(data.id)}`;
    for (let i = 0; i < 24; i++) {
      const link = document.querySelector(`a[href="${targetPath}"], a[href^="${targetPath}?"]`);
      const row = document.querySelector(`[data-testid="conversation-row-sidebar"][data-cascade-id="${data.id}"]`);
      const clickTarget = link || row?.querySelector('a, button') || row;
      if (clickTarget) {
        clickTarget.click();
        for (let j = 0; j < 10; j++) {
          await sleep(50);
          if (location.pathname === targetPath) return true;
        }
        break;
      }
      await sleep(50);
    }
    location.assign(targetUrl);
    return true;
  }

  async function fillNewBrowser(button, path, previousInputs) {
    // 宿主新标签默认打开 Google 首页，不是空地址；仍只操作本次新增的地址栏。
    for (let i = 0; i < 100 && button.isConnected && location.pathname === path; i++) {
      await sleep(60);
      const inputs = visible('browser-url-input').filter(el => !previousInputs.has(el));
      if (!inputs.length) continue;
      const input = inputs[inputs.length - 1];
      const form = input.closest(byId('browser-url-bar')) || input.form;
      button.title = '内置浏览器已打开；如未跳转，请在地址栏输入 gemini.google.com';
      const initialUrl = input.value.trim();
      if (!form || input.disabled || input.readOnly) return false;
      if (initialUrl && !['about:blank', 'https://www.google.com/', 'https://www.google.com', TARGET_URL].includes(initialUrl)) {
        button.title = '新浏览器地址已变化，为保留当前页面，请手动输入 gemini.google.com';
        return false;
      }
      input.focus();
      await sleep(50);
      if (!input.isConnected || location.pathname !== path || input.value.trim() !== initialUrl) continue;
      setInputValue(input, TARGET_URL);
      await sleep(50);
      if (!input.isConnected || location.pathname !== path || input.value !== TARGET_URL) return false;
      // 宿主提交时会优先选择自动补全项，失焦关闭建议后再提交精确 URL。
      input.blur();
      await sleep(50);
      if (!input.isConnected || location.pathname !== path || input.value !== TARGET_URL) return false;
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      button.title = '内置浏览器已打开，已提交 Gemini 网址';
      return true;
    }
    button.title = '未检测到内置浏览器地址栏，请检查宿主是否支持 Browser';
    return false;
  }

  function mount() {
  const anchors = visible('titlebar-more-actions');
  // 新对话可能没有更多菜单，仍可挂载在右上角辅助侧栏开关后。
  if (!anchors.length) anchors.push(...visible('toggle-aux-sidebar'));
  for (const legacy of document.querySelectorAll('[data-gemini-browser-shortcut]')) legacy.remove();
  for (const old of document.querySelectorAll('[data-gembridge-shortcut]')) {
    if (old.dataset.gembridgeShortcut === VERSION && old.disabled) continue;
    if (old.dataset.gembridgeShortcut !== VERSION ||
        !anchors.some(anchor => anchor.parentElement === old.parentElement)) old.remove();
  }
  for (const anchor of anchors) {
    if (!anchor.isConnected) continue;
    const existing = anchor.parentElement.querySelector('[data-gembridge-shortcut]');
    let button = existing;
    if (existing) {
      if (existing.dataset.gembridgeShortcut === VERSION) {
        if (anchor.nextElementSibling !== existing) anchor.after(existing);
      } else {
        existing.remove();
        button = null;
      }
    }
    if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.dataset.gembridgeShortcut = VERSION;
    button.className = anchor.className;
    button.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;-webkit-app-region:no-drag';
    button.title = '在辅助侧栏打开 Gemini';
    button.setAttribute('aria-label', button.title);
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('width', '16');
    icon.setAttribute('height', '16');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('fill', 'none');
    icon.setAttribute('stroke', 'currentColor');
    icon.setAttribute('stroke-width', '1.8');
    icon.setAttribute('stroke-linecap', 'round');
    icon.setAttribute('stroke-linejoin', 'round');
    icon.setAttribute('aria-hidden', 'true');
    icon.style.cssText = 'display:block;width:16px;height:16px;flex-shrink:0;pointer-events:none';
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', '12');
    circle.setAttribute('cy', '12');
    circle.setAttribute('r', '9');
    const meridians = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    meridians.setAttribute('d', 'M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18');
    icon.append(circle, meridians);
    button.append(icon);
    anchor.after(button);

    button.addEventListener('click', async () => {
      if (button.disabled) return;
      button.disabled = true;
      const path = location.pathname;
      const previousInputs = new Set(document.querySelectorAll(byId('browser-url-input')));
      try {
        let entry = await waitEntry(anchor, path, button);
        if (entry?.kind === 'newTabButton') {
          entry.el.click();
          entry = null;
          for (let i = 0; i < 60 && button.isConnected && location.pathname === path; i++) {
            await sleep(50);
            const searches = visible('new-tab-search-input');
            if (searches.length === 1) { entry = { kind: 'newTab', el: searches[0] }; break; }
          }
        }
        if (!button.isConnected || location.pathname !== path) return;
        if (!entry) {
          if (await openInDedicatedConversation(button)) return;
          if (button.title === '在辅助侧栏打开 Gemini') {
            button.title = '当前页面未提供浏览器入口，且无法创建 GemBridge 会话';
          }
          return;
        }
        if (entry.kind === 'newTab') {
          // RXd 的 web__open 会按宿主策略回退到系统浏览器；卡片始终创建内置浏览器。
          const view = entry.el.closest(byId('side-panel-new-tab-view'));
          const previousQuery = entry.el.value;
          if (previousQuery) setInputValue(entry.el, '');
          let card;
          for (let i = 0; i < 40 && button.isConnected && location.pathname === path; i++) {
            card = view?.querySelector(byId('new-tab-card-new-preview'));
            if (card?.getClientRects().length && !card.disabled && card.getAttribute('aria-disabled') !== 'true') break;
            card = null;
            await sleep(50);
          }
          if (!button.isConnected || location.pathname !== path) return;
          if (!card) {
            if (entry.el.isConnected && !entry.el.value) setInputValue(entry.el, previousQuery);
            button.title = '当前辅助侧栏没有可用的 Browser 卡片';
            return;
          }
          card.click();
        } else {
          await openDropdown(entry.el, button, path);
          for (let i = 0; i < 20 && !visible('side-panel-plus-new-preview').length &&
              button.isConnected && location.pathname === path; i++) await sleep(50);
          if (!button.isConnected || location.pathname !== path) return;
          const item = visible('side-panel-plus-new-preview')[0];
          if (!item) {
            button.title = '当前菜单没有可用的内置浏览器';
            return;
          }
          item.click();
        }
        button.title = '正在打开内置浏览器…';
        await fillNewBrowser(button, path, previousInputs);
      } catch {
        button.title = '打开内置浏览器失败，请重试或检查宿主版本';
      } finally {
        button.disabled = false;
        button.setAttribute('aria-label', button.title);
        document.querySelector('[data-gembridge-notice]')?.remove();
        mount();
      }
    });
    }
    const pendingId = sessionStorage.getItem('gembridgeAutoOpen');
    if (pendingId && autoOpeningId !== pendingId && location.pathname === `/c/${pendingId}`) {
      autoOpeningId = pendingId;
      (async () => {
        try {
          for (let i = 0; i < 80 && button.isConnected && location.pathname === `/c/${pendingId}`; i++) {
            if (!button.disabled && (findEntry(anchor) || visible('toggle-aux-sidebar').length)) {
              await sleep(350);
              if (!button.isConnected || location.pathname !== `/c/${pendingId}`) return;
              sessionStorage.removeItem('gembridgeAutoOpen');
              button.click();
              return;
            }
            await sleep(100);
          }
          sessionStorage.removeItem('gembridgeAutoOpen');
        } finally {
          if (autoOpeningId === pendingId) autoOpeningId = '';
        }
      })();
    }
  }
  }
  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; mount(); });
  });
  window.__gembridgeToolbar = { version: VERSION, observer, mount };
  mount();
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
