/**
 * 本插件自己的 HTTP 面：一个前缀 + token，和 dsh-better-ears 同一套边界。
 *
 * 为什么要有 HTTP 面：睡眠状态是「跨进程的事实」——QQ 桥接、B 站桥接、桌宠脚本、
 * 甚至一个 shell 脚本都可能是事件来源。它们不该被迫了解桥接内部结构，只 POST 三种事件：
 *   private（有人私聊她）/ group（群里说话，不唤醒）/ pet（桌宠被点或被接管）。
 */

const PAGE_PATH = '/host-deepsleep';
const API_PREFIX = PAGE_PATH + '/api';
const MAX_BODY = 16 * 1024;

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sameToken(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i += 1) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(httpError(413, '请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(httpError(400, '请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function page() {
  return `<!doctype html><meta charset="utf-8"><title>${PAGE_PATH.slice(1)}</title>
<style>body{font:14px/1.6 -apple-system,system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#1f2329}
pre{background:#f2f3f5;padding:12px;border-radius:8px;overflow:auto;font-size:12px}code{background:#f2f3f5;padding:2px 6px;border-radius:4px}</style>
<h1>${PAGE_PATH.slice(1)}</h1>
<p>这是睡眠中枢的只读状态页。QQ/B站桥接上报事件用 <code>POST ${API_PREFIX}/activity</code>，
请求头带 <code>x-deepsleep-token</code>（见插件日志或设置项 apiToken）；POST 不接受 URL 里的 token。</p>
<pre id="s">加载中…</pre>
<script>
(function () {
  var token = new URLSearchParams(location.search).get('token') || '';
  var out = document.getElementById('s');
  if (!token) { out.textContent = '缺少 token：请用带 ?token=… 的完整状态页地址打开（地址见插件日志）。'; return; }
  fetch('${API_PREFIX}/state', { headers: { 'x-deepsleep-token': token } })
    .then(function (r) { return r.json(); })
    .then(function (d) { out.textContent = JSON.stringify(d, null, 2); })
    .catch(function (e) { out.textContent = String(e); });
})();
</script>`;
}

/**
 * @param {object} options
 * @param {object} options.ctx
 * @param {() => string} options.token  当前令牌（可在设置里固定）
 * @param {() => Promise<object>} options.snapshot
 * @param {(body:object)=>Promise<object>} options.nap
 * @param {(body:object)=>Promise<object>} options.wake
 * @param {(body:object)=>Promise<object>} options.activity
 * @param {(body:object)=>Promise<object>} options.insomnia
 * @param {(message:string, error?:any)=>void} [options.log]
 * @returns {null | {url:string, dispose:()=>void}}
 */
export function createServer({ ctx, token, snapshot, stats, nap, wake, activity, insomnia, log = () => {} }) {
  const webServer = ctx?.get?.('webServer');
  if (!webServer || typeof webServer.register !== 'function') return null;

  const handle = async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = String(req.method || 'GET').toUpperCase();
      const headerToken = String(req.headers?.['x-deepsleep-token'] || '');
      const queryToken = String(url.searchParams.get('token') || '');
      // POST/写操作只认请求头：URL 里的 token 会留在浏览器历史与日志里；GET 允许 ?token= 方便打开状态页
      const supplied = method === 'GET' ? (queryToken || headerToken) : headerToken;
      const expected = token();
      if (!sameToken(supplied, expected)) return json(res, 401, { ok: false, error: 'token 无效' });

      if (url.pathname === PAGE_PATH && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        });
        res.end(page());
        return;
      }
      if (!url.pathname.startsWith(API_PREFIX + '/')) return json(res, 404, { ok: false, error: 'not found' });

      const action = url.pathname.slice(API_PREFIX.length);
      if (method === 'GET' && action === '/state') {
        const detail = url.searchParams.get('detail') === '1';
        return json(res, 200, { ok: true, ...(await snapshot({ detail })) });
      }
      if (method === 'GET' && action === '/stats') return json(res, 200, { ok: true, ...(await stats()) });
      if (method === 'POST') {
        const body = await readBody(req);
        if (action === '/nap') return json(res, 200, { ok: true, ...(await nap(body || {})) });
        if (action === '/wake') return json(res, 200, { ok: true, ...(await wake(body || {})) });
        if (action === '/activity') return json(res, 200, { ok: true, ...(await activity(body || {})) });
        if (action === '/insomnia') return json(res, 200, { ok: true, ...(await insomnia(body || {})) });
      }
      return json(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      const message = String(error?.message ?? error).slice(0, 300);
      if (status >= 500) log('HTTP 处理出错', error);
      if (!res.headersSent) json(res, status, { ok: false, error: message });
      else res.end();
    }
  };

  let dispose = null;
  try {
    dispose = webServer.register({ kind: 'prefix', path: PAGE_PATH, handler: handle });
  } catch (error) {
    log('[deepsleep] 路由注册失败', error);
    return null;
  }
  const origin = webServer.getOrigin?.() || ('http://127.0.0.1:' + webServer.port);
  return {
    url: `${origin}${PAGE_PATH}?token=${encodeURIComponent(token())}`,
    dispose() { try { dispose?.(); } catch { /* ignore */ } },
  };
}

export { PAGE_PATH, API_PREFIX };
