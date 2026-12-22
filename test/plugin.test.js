/**
 * 插件外壳的冒烟测试：不连真宿主、不连真桌宠。
 *
 * 验证的是「别把宿主带崩」这件事：
 *   · apply 能跑完并返回 dispose；
 *   · 工具全部注册上名字；
 *   · 没桌宠时 available:false（桌宠部分禁用），而不是抛错；
 *   · 状态文件落在 DSH_HOME 里。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { apply, name } from '../index.js';

function fakeCtx() {
  const registered = [];
  const routes = [];
  const webServer = {
    register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1); }; },
    getOrigin: () => 'http://127.0.0.1:1',
    port: 1,
  };
  return {
    registered,
    routes,
    logger: { info() {}, warn() {} },
    tools: { register(tool) { registered.push(tool); return () => {}; } },
    get(service) { return service === 'webServer' ? webServer : undefined; },
    on() { return () => {}; },
  };
}

test('插件名与导出形状符合宿主约定', () => {
  assert.equal(name, 'dsh-deepsleep');
  assert.equal(typeof apply, 'function');
});

test('apply 能跑完、注册工具与路由、没桌宠也不炸', async () => {
  const home = mkdtempSync(join(tmpdir(), 'deepsleep-test-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = fakeCtx();
  try {
    const dispose = apply(ctx, { napMinutes: 20, tickMs: 60_000 });
    assert.equal(typeof dispose, 'function');
    const names = ctx.registered.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'deepsleep_insomnia', 'deepsleep_nap', 'deepsleep_report', 'deepsleep_state', 'deepsleep_stats', 'deepsleep_wake',
    ]);
    assert.equal(ctx.routes.length, 1, '应该注册一个前缀路由');
    assert.equal(ctx.routes[0].path, '/host-deepsleep');
    // 令牌与状态都落在 DSH_HOME 下（不是仓库里）
    assert.ok(existsSync(join(home, 'deepsleep', 'token')));
    assert.ok(readFileSync(join(home, 'deepsleep', 'token'), 'utf8').trim().length >= 32);
    dispose();
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

test('工具能被调用：睡下→状态读得到，没桌宠时明确写 available:false', async () => {
  const home = mkdtempSync(join(tmpdir(), 'deepsleep-test-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = fakeCtx();
  try {
    apply(ctx, { napMinutes: 15, pet: { enabled: false } });
    const byName = new Map(ctx.registered.map((t) => [t.name, t]));
    const nap = await byName.get('deepsleep_nap').execute({ minutes: 15, kind: 'nap', note: 'test' });
    assert.match(nap.text, /打盹中/);
    assert.equal(nap.summary.phase, 'nap');
    assert.equal(nap.pet?.ok, false, '没有桌宠就必须明确失败，而不是假装睡了');

    const state = await byName.get('deepsleep_state').execute({});
    assert.equal(state.summary.sleeping, true);
    assert.equal(state.pet.available, false);
    // 瘦身：默认快照不带 week/debt/bias/energy 这些低频数据（省 token / 减体积）
    assert.equal(state.week, undefined);
    assert.equal(state.debt, undefined);
    assert.equal(state.bias, undefined);
    assert.equal(state.energy, undefined);

    const wake = await byName.get('deepsleep_wake').execute({ reason: 'self' });
    assert.equal(wake.summary.sleeping, false);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});

// 事件流水（2026-12-12）：一次睡/醒归档一行。出事时（她名义醒着、桥接还在睡）
// 以前只能翻桥接日志；现在一行 JSON 就说清「谁、什么时候、把她弄成什么状态」。
test('睡和醒各留一条事件流水，来源和期限都写清楚', async () => {
  const home = mkdtempSync(join(tmpdir(), 'deepsleep-test-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ctx = fakeCtx();
  try {
    apply(ctx, { napMinutes: 15, pet: { enabled: false }, tickMs: 60_000 });
    const byName = new Map(ctx.registered.map((t) => [t.name, t]));
    await byName.get('deepsleep_nap').execute({ minutes: 15, kind: 'nap', note: '测试：打盹' });
    await byName.get('deepsleep_wake').execute({ reason: 'called' });

    const file = join(home, 'deepsleep', 'events.jsonl');
    assert.ok(existsSync(file), '事件流水要落盘');
    const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((e) => e.source), ['nap', 'wake'], '睡、醒各一条，来源分开');
    assert.equal(lines[0].phase, 'nap');
    assert.equal(lines[0].prevPhase, 'awake');
    assert.equal(lines[0].ownAlarm, true, '她自己说了 15 分钟 → 是自己的闹钟');
    assert.equal(lines[0].note, '测试：打盹');
    assert.equal(lines[1].phase, 'awake');
    assert.equal(lines[1].prevPhase, 'nap');
    assert.equal(lines[1].wakeReason, 'called', '被谁叫醒的也记下来');
    assert.ok(lines[0].at > 0);
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});
