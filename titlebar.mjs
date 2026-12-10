import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function buildInjectExpression(config, script) {
  return `if (!window.__gembridgeSidecarGuard) {
    let current = window.__gembridgeSidecar;
    Object.defineProperty(window, '__gembridgeSidecar', {
      configurable: true,
      enumerable: true,
      get() { return current; },
      set(next) {
        if (next && typeof next === 'object' &&
            Number(next.startedAt || 0) >= Number(current?.startedAt || 0)) current = next;
      }
    });
    window.__gembridgeSidecarGuard = true;
  }
  window.__gembridgeSidecar = ${JSON.stringify(config)}; ${script}`;
}

// 支持通过 AGY_DEVTOOLS_PORT_FILE 指定自定义调试端口文件，默认读取 Antigravity 本机 DevToolsActivePort。
export function startTitlebar(sidecar = {}) {
  const startedAt = Number(sidecar.startedAt) || Date.now();
  const config = { port: sidecar.port || 0, token: sidecar.token || '', startedAt };
  if (process.platform !== 'win32' || (!process.env.AGY_DEVTOOLS_PORT_FILE && !process.env.APPDATA) || typeof WebSocket !== 'function') {
    console.error('标题栏需要 Windows 和带 WebSocket 的 Node.js 22；辅助侧栏入口仍可使用。');
    return;
  }
  const portFile = process.env.AGY_DEVTOOLS_PORT_FILE || join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort');
  let busy = false;
  let stopped = false;
  const sockets = new Set();
  async function refresh() {
    if (busy || stopped) return;
    busy = true;
    try {
      const port = Number((await readFile(portFile, 'utf8')).split(/\r?\n/, 1)[0]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return;
      const base = `127.0.0.1:${port}`;
      const res = await fetch(`http://${base}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(1800) });
      if (!res.ok) return;
      for (const page of await res.json()) {
        if (page.type !== 'page' || !/^https:\/\/(?:localhost|127\.0\.0\.1):\d+(?:\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/.test(page.url)) continue;
        if (!/^[\da-f]+$/i.test(page.id) || page.webSocketDebuggerUrl !== `ws://${base}/devtools/page/${page.id}`) continue;
        if (stopped) return;
        const script = await readFile(new URL('./toolbar.js', import.meta.url), 'utf8');
        await new Promise(done => {
          const ws = new WebSocket(page.webSocketDebuggerUrl);
          sockets.add(ws);
          const timer = setTimeout(finish, 2500);
          function finish() {
            clearTimeout(timer);
            sockets.delete(ws);
            try { ws.close(); } catch {}
            done();
          }
          ws.onclose = finish;
          ws.onerror = finish;
          ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Page.getFrameTree' }));
          ws.onmessage = ({ data }) => {
            try {
            const { id, result } = JSON.parse(data);
            if (!id) return;
            if (id === 1 && result?.frameTree?.frame.url === page.url && result.frameTree.frame.url.startsWith('https://')) {
              ws.send(JSON.stringify({ id: 2, method: 'Page.createIsolatedWorld', params: {
                frameId: result.frameTree.frame.id, worldName: 'gembridge-titlebar'
              } }));
            } else if (id === 2 && result?.executionContextId) {
              ws.send(JSON.stringify({ id: 3, method: 'Runtime.evaluate', params: {
                contextId: result.executionContextId,
                expression: `if ([...document.scripts].some(s => {
                  try { const u = new URL(s.src); return u.origin === location.origin && u.pathname === '/main.js'; }
                  catch { return false; }
                })) { ${buildInjectExpression(config, script)} }`
              } }));
            } else finish();
            } catch { finish(); }
          };
        });
      }
    } catch { /* 未开启调试或桌面端已退出时，等待下次检查。 */ }
    finally { busy = false; }
  }
  void refresh();
  const interval = setInterval(refresh, 1500);
  interval.unref();
  return () => {
    stopped = true;
    clearInterval(interval);
    for (const ws of sockets) { try { ws.close(); } catch {} }
  };
}
