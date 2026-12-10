import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildInjectExpression } from '../titlebar.mjs';

const toolbarPath = fileURLToPath(new URL('../toolbar.js', import.meta.url));
const toolbar = await readFile(toolbarPath, 'utf8');

class FakeElement {
  constructor(testId = '') {
    this.dataset = testId ? { testid: testId } : {};
    this.attrs = {};
    this.children = [];
    this.handlers = {};
    this.parentElement = null;
    this.className = '';
    this.style = {};
    this.title = '';
    this.disabled = false;
    this.value = '';
    this.isConnected = true;
  }

  getClientRects() { return [this]; }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    return this.parentElement.children[this.parentElement.children.indexOf(this) + 1] || null;
  }
  closest() { return null; }
  querySelector(selector) { return this.children.find(child => matches(child, selector)) || null; }
  addEventListener(name, callback) { this.handlers[name] = callback; }
  setAttribute(name, value) { this.attrs[name] = value; }
  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
  }
  after(element) {
    const previousIndex = this.parentElement.children.indexOf(element);
    if (previousIndex >= 0) this.parentElement.children.splice(previousIndex, 1);
    element.parentElement = this.parentElement;
    this.parentElement.children.splice(this.parentElement.children.indexOf(this) + 1, 0, element);
  }
  click() { this.handlers.click?.(); }
}

function matches(element, selector) {
  const testId = selector.match(/^\[data-testid="([^"]+)"\]$/)?.[1];
  if (testId) return element.dataset.testid === testId;
  if (selector === '[data-gembridge-shortcut]') return Boolean(element.dataset.gembridgeShortcut);
  return false;
}

function createToolbarPage({ pathname, search = '', response = { ok: true, status: 200, id: 'created-session' } }) {
  const parent = new FakeElement();
  const anchor = new FakeElement('titlebar-more-actions');
  anchor.parentElement = parent;
  parent.children.push(anchor);
  const toggle = new FakeElement('toggle-aux-sidebar');
  toggle.getAttribute = name => name === 'aria-expanded' ? 'true' : null;
  const document = {
    documentElement: new FakeElement(),
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    querySelectorAll(selector) {
      if (selector === '[data-gembridge-shortcut]') {
        return parent.children.filter(child => matches(child, selector));
      }
      const testId = selector.match(/^\[data-testid="([^"]+)"\]$/)?.[1];
      if (testId === 'titlebar-more-actions') return [anchor];
      if (testId === 'toggle-aux-sidebar') return [toggle];
      return [];
    },
    querySelector() { return null; },
  };
  const location = {
    protocol: 'https:',
    hostname: 'localhost',
    pathname,
    search,
    assigned: '',
    assign(url) { this.assigned = url; },
  };
  const requests = [];
  const stored = new Map();
  const window = { top: null, __gembridgeSidecar: { port: 43210, token: 'test-only', startedAt: 1 } };
  window.top = window;
  const context = {
    window,
    document,
    location,
    URLSearchParams,
    fetch: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: response.ok,
        status: response.status,
        json: async () => ({
          ...(response.id ? { id: response.id } : {}),
          ...(response.error ? { error: response.error } : {}),
        }),
      };
    },
    sessionStorage: {
      getItem: key => stored.get(key) || null,
      setItem: (key, value) => stored.set(key, value),
      removeItem: key => stored.delete(key),
    },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: callback => callback(),
    setTimeout: callback => { callback(); return 0; },
    clearTimeout() {},
    console,
  };
  runInNewContext(toolbar, context);
  return { anchor, location, requests, stored, button: parent.children.find(child => child.dataset.gembridgeShortcut) };
}

test('新对话页没有 Browser 入口时创建会话并导航，不把原有侧栏开关当作路由成功', { timeout: 2000 }, async () => {
  const page = createToolbarPage({ pathname: '/p/project-42' });
  assert.ok(page.button);
  assert.equal(page.button.dataset.gembridgeShortcut, '19');
  await page.button.handlers.click();
  assert.equal(page.requests.length, 1);
  assert.equal(JSON.parse(page.requests[0].init.body).projectId, 'project-42');
  assert.equal(page.location.assigned, '/c/created-session?project=project-42');
  assert.equal(page.stored.get('gembridgeAutoOpen'), 'created-session');
});

test('项目路径中的 URL 编码字符会解码后创建会话', { timeout: 2000 }, async () => {
  const page = createToolbarPage({ pathname: '/p/%E9%A1%B9%E7%9B%AE-42' });
  await page.button.handlers.click();
  assert.equal(JSON.parse(page.requests[0].init.body).projectId, '项目-42');
  assert.equal(page.location.assigned, '/c/created-session?project=%E9%A1%B9%E7%9B%AE-42');
});

test('标题栏注入只允许相同或更新的 sidecar 启动时间覆盖配置', () => {
  const window = { __gembridgeSidecar: { port: 1001, token: 'new', startedAt: 20 } };
  runInNewContext(buildInjectExpression(
    { port: 1002, token: 'newer', startedAt: 30 },
    'window.__gembridgeSidecar = { port: 9999, token: "toolbar" };'
  ), { window });
  assert.deepEqual({ ...window.__gembridgeSidecar }, { port: 1002, token: 'newer', startedAt: 30 });
  window.__gembridgeSidecar = { port: 1003, token: 'legacy' };
  window.__gembridgeSidecar = { port: 1004, token: 'older', startedAt: 29 };
  assert.deepEqual({ ...window.__gembridgeSidecar }, { port: 1002, token: 'newer', startedAt: 30 });
  window.__gembridgeSidecar = { port: 1005, token: 'future', startedAt: 31 };
  assert.deepEqual({ ...window.__gembridgeSidecar }, { port: 1005, token: 'future', startedAt: 31 });
});

test('会话创建接口失败时顶栏图标显示可诊断的 HTTP 状态', { timeout: 2000 }, async () => {
  const error = 'ECONNREFUSED ' + 'x'.repeat(140);
  const page = createToolbarPage({
    pathname: '/',
    response: { ok: false, status: 503, error },
  });
  await page.button.handlers.click();
  assert.equal(page.location.assigned, '');
  assert.equal(page.button.title, `无法创建 GemBridge 会话：sidecar 返回 HTTP 503：${error.slice(0, 120)}`);
});
