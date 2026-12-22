/**
 * HTTP 面的契约测试：token 边界、查询串规则、请求体校验、状态码。
 *
 * 不连真宿主：给 createServer 一个假 webServer，把注册到的 handler 抓出来，
 * 用最小的假 req/res 直接调。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createServer, PAGE_PATH, API_PREFIX } from '../lib/server.js';

const TOKEN = 'tok-1234567890';

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
      this.headersSent = true;
      return this;
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk);
    },
  };
}

function makeReq({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  const listeners = {};
  const req = {
    method,
    url,
    headers,
    destroyed: false,
    on(event, fn) {
      (listeners[event] ||= []).push(fn);
      return req;
    },
    destroy() {
      req.destroyed = true;
    },
    fire() {
      setImmediate(() => {
        if (body) {
          for (const fn of listeners.data || []) fn(Buffer.from(body, 'utf8'));
        }
        if (!req.destroyed) for (const fn of listeners.end || []) fn();
      });
    },
  };
  return req;
}

async function invoke(handler, opts) {
  const req = makeReq(opts);
  const res = makeRes();
  const pending = handler(req, res);
  req.fire();
  await pending;
  return res;
}

function setup(overrides = {}) {
  const calls = { snapshot: [], stats: 0, nap: [], wake: [], activity: [], insomnia: [], log: [] };
  const routes = [];
  const webServer = {
    register(route) {
      routes.push(route);
      return () => { routes.splice(routes.indexOf(route), 1); };
    },
    getOrigin: () => 'http://127.0.0.1:4321',
    port: 4321,
  };
  const server = createServer({
    ctx: { get: (service) => (service === 'webServer' ? webServer : undefined) },
    token: () => TOKEN,
    snapshot: async (opts) => { calls.snapshot.push(opts); return { summary: { phase: 'awake' }, pet: { available: false } }; },
    stats: async () => { calls.stats += 1; return { week: { days: 7 }, debt: { bias: 0 } }; },
    nap: async (body) => { calls.nap.push(body); return { summary: { phase: 'nap' } }; },
    wake: async (body) => { calls.wake.push(body); return { summary: { phase: 'awake' } }; },
    activity: async (body) => { calls.activity.push(body); return { summary: { phase: 'awake' } }; },
    insomnia: async (body) => { calls.insomnia.push(body); return { summary: { phase: 'awake' } }; },
    log: (...args) => calls.log.push(args),
    ...overrides,
  });
  assert.ok(server, 'createServer 应该返回服务对象');
  assert.equal(routes.length, 1);
  return { server, route: routes[0], calls };
}

test('注册：前缀路由 + 状态页 url 带 token（日志里会打码）', () => {
  const { server, route } = setup();
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, PAGE_PATH);
  assert.equal(typeof route.handler, 'function');
  assert.ok(server.url.includes(PAGE_PATH));
  assert.ok(server.url.includes('token='));
  server.dispose();
});

test('鉴权：没带 token / 错 token → 401，且不调用任何业务函数', async () => {
  const { route, calls } = setup();
  const none = await invoke(route.handler, { url: API_PREFIX + '/state' });
  assert.equal(none.statusCode, 401);
  assert.equal(JSON.parse(none.body).ok, false);

  const wrong = await invoke(route.handler, {
    url: API_PREFIX + '/state', headers: { 'x-deepsleep-token': 'nope' },
  });
  assert.equal(wrong.statusCode, 401);
  assert.equal(calls.snapshot.length, 0);
});

test('GET /state：query 或 header 都认；detail=1 透传；/stats 走 stats', async () => {
  const { route, calls } = setup();
  const viaQuery = await invoke(route.handler, { url: `${API_PREFIX}/state?token=${TOKEN}` });
  assert.equal(viaQuery.statusCode, 200);
  assert.equal(JSON.parse(viaQuery.body).ok, true);
  assert.deepEqual(calls.snapshot[0], { detail: false });

  const viaHeader = await invoke(route.handler, {
    url: `${API_PREFIX}/state?detail=1`, headers: { 'x-deepsleep-token': TOKEN },
  });
  assert.equal(viaHeader.statusCode, 200);
  assert.deepEqual(calls.snapshot[1], { detail: true });

  const stats = await invoke(route.handler, { url: `${API_PREFIX}/stats`, headers: { 'x-deepsleep-token': TOKEN } });
  assert.equal(stats.statusCode, 200);
  assert.equal(calls.stats, 1);
});

test('POST：只认 header token —— URL 里的 token 不放行；header 放行并解析 JSON body', async () => {
  const { route, calls } = setup();
  const viaQuery = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/activity?token=${TOKEN}`,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ surface: 'private' }),
  });
  assert.equal(viaQuery.statusCode, 401);
  assert.equal(calls.activity.length, 0);

  const ok = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/activity`,
    headers: { 'x-deepsleep-token': TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ surface: 'private', note: 'hi' }),
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calls.activity[0], { surface: 'private', note: 'hi' });

  // 空 body 也允许（当作 {}）
  const empty = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/wake`, headers: { 'x-deepsleep-token': TOKEN },
  });
  assert.equal(empty.statusCode, 200);
  assert.deepEqual(calls.wake[0], {});
});

test('请求体：非法 JSON → 400；超 16KB → 413；不崩', async () => {
  const { route } = setup();
  const bad = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/nap`, headers: { 'x-deepsleep-token': TOKEN }, body: '{oops',
  });
  assert.equal(bad.statusCode, 400);
  assert.match(JSON.parse(bad.body).error, /JSON/);

  const huge = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/nap`, headers: { 'x-deepsleep-token': TOKEN },
    body: JSON.stringify({ note: 'x'.repeat(20 * 1024) }),
  });
  assert.equal(huge.statusCode, 413);
  assert.equal(JSON.parse(huge.body).ok, false);
});

test('校验错误（带 statusCode 400）→ 400 透传文案；内部异常 → 500 且写日志', async () => {
  const { route, calls } = setup({
    nap: async () => {
      const error = new Error('kind 非法：x（可选 nap | deep）');
      error.statusCode = 400;
      throw error;
    },
    wake: async () => { throw new Error('boom'); },
  });
  const bad = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/nap`, headers: { 'x-deepsleep-token': TOKEN }, body: JSON.stringify({ kind: 'x' }),
  });
  assert.equal(bad.statusCode, 400);
  assert.match(JSON.parse(bad.body).error, /kind 非法/);

  const crash = await invoke(route.handler, {
    method: 'POST', url: `${API_PREFIX}/wake`, headers: { 'x-deepsleep-token': TOKEN }, body: '{}',
  });
  assert.equal(crash.statusCode, 500);
  assert.equal(JSON.parse(crash.body).ok, false);
  assert.ok(calls.log.length >= 1, '500 要留日志');
});

test('状态页：200 HTML、不内嵌 token、带 CSP/referrer-policy；脚本从 location.search 取 token', async () => {
  const { route } = setup();
  const page = await invoke(route.handler, { url: `${PAGE_PATH}?token=${TOKEN}` });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.ok(!page.body.includes(TOKEN), 'HTML 里不许出现 token');
  assert.ok(page.body.includes('x-deepsleep-token'));
  assert.ok(page.body.includes('location.search'));

  // 状态页本身没 token 也要 401（页面 URL 必须带 ?token=）
  const noToken = await invoke(route.handler, { url: PAGE_PATH });
  assert.equal(noToken.statusCode, 401);
});

test('未知路由 / 不支持的方法 → 404', async () => {
  const { route } = setup();
  const unknown = await invoke(route.handler, { url: `${API_PREFIX}/unknown`, headers: { 'x-deepsleep-token': TOKEN } });
  assert.equal(unknown.statusCode, 404);
  const outside = await invoke(route.handler, { url: '/elsewhere', headers: { 'x-deepsleep-token': TOKEN } });
  assert.equal(outside.statusCode, 404);
  // PUT 不认 query token（非 GET 一律只认 header）；带了 header 但方法不支持 → 404
  const putQuery = await invoke(route.handler, { method: 'PUT', url: `${API_PREFIX}/nap?token=${TOKEN}`, body: '{}' });
  assert.equal(putQuery.statusCode, 401);
  const put = await invoke(route.handler, {
    method: 'PUT', url: `${API_PREFIX}/nap`, headers: { 'x-deepsleep-token': TOKEN }, body: '{}',
  });
  assert.equal(put.statusCode, 404);
});
