/**
 * 桌宠适配层的契约测试：形状对齐 dsh-pet 0.4.9 真实响应，不连真桌宠。
 *
 * 这里锁的是两次实测踩到的坑：
 *   · 睡姿是 `pets.<id>.sleep.data.sleeping`，不是全局 `sections.sleep`（读错就永远读不到被打断）；
 *   · 探测成功后必须把 `reason` 清空，否则「不可用（no-config）」会和 available:true 同时出现；
 *   · 宿主重启会清空桌宠的睡眠态（SleepStore 是内存态），她本来就睡着时要补推一次睡姿。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { apply } from '../index.js';
import { detectPet, petSleeping, petSleepWatch } from '../lib/pet.js';

/** 用假 fetch 顶替全局 fetch；返回收到的请求列表。 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    const out = await handler(u, init);
    return { ok: out.status ? out.status < 400 : true, status: out.status || 200, json: async () => out.body ?? null };
  };
  return calls;
}

const realConfig = {
  main: {
    pets: [{ id: 'main' }, { id: 'pet-2' }],
    animations: { sleep: [{ start: ['sleep-in'], loop: ['sleep-loop'], end: ['sleep-out'] }] },
  },
};

test('detectPet：认得真实配置形状，成功后 reason 为空（不留上次的失败原因）', async () => {
  stubFetch(() => ({ body: realConfig }));
  const found = await detectPet('http://127.0.0.1:62658', 'main');
  assert.equal(found.available, true);
  assert.equal(found.reason, '');
  assert.equal(found.hasSleepSets, true);
});

test('detectPet：没有配置面 → no-config；没有这只宠物 → no-such-pet', async () => {
  stubFetch(() => ({ body: {} }));
  assert.equal((await detectPet('http://x', 'main')).reason, 'no-config');
  stubFetch(() => ({ body: realConfig }));
  const missing = await detectPet('http://x', 'pet-9');
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'no-such-pet');
});

test('petSleeping：读 pets.<id>.sleep.data，data 为 null 当作没在睡', async () => {
  stubFetch(() => ({ body: { counter: 1, sections: {}, pets: { main: { sleep: { counter: 9, data: { sleeping: true, start: 'a', loop: 'b', end: 'c' } } } } } }));
  assert.equal(await petSleeping('http://x', 'main'), true);

  stubFetch(() => ({ body: { counter: 1, sections: {}, pets: { main: { sleep: { counter: 0, data: null } } } } }));
  assert.equal(await petSleeping('http://x', 'main'), false);

  // 刚重启、叶子都还没建：读不到就是 null，不许猜
  stubFetch(() => ({ body: { counter: 1, sections: {}, pets: {} } }));
  assert.equal(await petSleeping('http://x', 'main'), null);

  // 旧版本兜底：曾经放在 sections.sleep
  stubFetch(() => ({ body: { sections: { sleep: { data: { sleeping: true } } } } }));
  assert.equal(await petSleeping('http://x', 'main'), true);
});

test('长轮询：把 since/timeout 带上去，回来解析 counter 与睡姿（点醒不用等 3 秒）', async () => {
  const calls = stubFetch(() => ({
    body: { counter: 1797019000000, sections: {}, pets: { main: { sleep: { counter: 1797019000000, data: { sleeping: false } } } } },
  }));
  const res = await petSleepWatch('http://127.0.0.1:62658', 'main', 1797018999000, 9_000);
  assert.deepEqual(res, { counter: 1797019000000, sleeping: false });
  assert.match(calls[0].url, /\/dsh-pet-7340\/state\?pet=main&since=1797018999000&timeout=9000$/);

  // 断线/形状不对 → null（调用方下一拍重挂，不许当成「醒了」）
  globalThis.fetch = async () => { throw new Error('boom'); };
  assert.equal(await petSleepWatch('http://x', 'main', 1, 100), null);
});

test('绝不写桌宠配置：跑一整轮只许 GET /config 与 POST /sleep|/wake', async () => {
  const home = mkdtempSync(join(tmpdir(), 'deepsleep-nocfg-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  mkdirSync(join(home, 'deepsleep'), { recursive: true });
  writeFileSync(join(home, 'deepsleep', 'state.json'), JSON.stringify({ phase: 'awake', lastSeenAt: Date.now() }), 'utf8');
  const calls = stubFetch((url) => {
    if (url.includes('/dsh-pet-7340/config')) return { body: realConfig };
    if (url.includes('/dsh-pet-7340/state')) return { body: { counter: 1, sections: {}, pets: { main: { sleep: { counter: 1, data: null } } } } };
    return { body: { ok: true, sleeping: true } };
  });
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register() { return () => {}; } },
    get: (s) => (s === 'webServer' ? { register() { return () => {}; }, getOrigin: () => 'http://127.0.0.1:62658', port: 62658 } : undefined),
    on() { return () => {}; },
  };
  let dispose;
  try {
    dispose = apply(ctx, { tickMs: 1_000, napMinutes: 15 });
    await new Promise((r) => setTimeout(r, 1_200));
    // 醒着时也该补挂长轮询；关键是没有一条写配置的请求（PUT/POST /config 会重建白名单并重启 Helper）
    const writes = calls.filter((c) => c.method !== 'GET');
    for (const c of writes) {
      assert.ok(/\/dsh-pet-7340\/(sleep|wake)/.test(c.url), `不该有这种写请求：${c.method} ${c.url}`);
      assert.ok(!/\/config/.test(c.url), '断言失败：碰了桌宠配置');
    }
  } finally {
    dispose?.();
    globalThis.fetch = undefined;
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

test('启动时她本来就睡着 → 补推一次睡姿给桌宠（不要等 5 分钟）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'deepsleep-pet-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const now = Date.now();
  mkdirSync(join(home, 'deepsleep'), { recursive: true });
  writeFileSync(join(home, 'deepsleep', 'state.json'), JSON.stringify({
    phase: 'deep', since: now - 30 * 60_000, until: 0, kind: 'deep', lastSeenAt: now, auto: false,
  }), 'utf8');

  const calls = stubFetch((url) => {
    if (url.includes('/dsh-pet-7340/config')) return { body: realConfig };
    if (url.includes('/dsh-pet-7340/state')) {
      return { body: { counter: 1, sections: {}, pets: { main: { sleep: { counter: 1, data: { sleeping: true, start: 'a', loop: 'b', end: 'c' } } } } } };
    }
    if (url.includes('/dsh-pet-7340/sleep')) return { body: { ok: true, sleeping: true, start: 'sleep-in' } };
    return { body: {} };
  });

  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register() { return () => {}; } },
    get: (s) => (s === 'webServer' ? { register() { return () => {}; }, getOrigin: () => 'http://127.0.0.1:62658', port: 62658 } : undefined),
    on() { return () => {}; },
  };
  let dispose;
  try {
    dispose = apply(ctx, { tickMs: 1_000, napMinutes: 20, pet: { enabled: true } });
    await new Promise((r) => setTimeout(r, 1_600));
    const posts = calls.filter((c) => c.method === 'POST' && c.url.includes('/dsh-pet-7340/sleep'));
    assert.equal(posts.length, 1, '睡着的状态下应该补推一次 /sleep');
  } finally {
    dispose?.();
    globalThis.fetch = undefined;
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});
