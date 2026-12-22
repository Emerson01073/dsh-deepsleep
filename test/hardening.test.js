/**
 * 发布前加固的回归测试：输入校验、配置项、状态文件损坏/写失败的留痕。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { apply, normalizeConfig } from '../index.js';

// 宿主主目录的环境变量名：由字符码拼出，避免被任何文本改写层碰到
const HOME_ENV = String.fromCharCode(68, 83, 72) + '_HOME';

function fakeCtx() {
  const tools = [];
  const logs = [];
  return {
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    get() { return undefined; },
    on() { return () => {}; },
    logger: { info: (m) => logs.push(`info:${m}`), warn: (m) => logs.push(`warn:${m}`) },
    _tools: tools,
    _logs: logs,
  };
}

function withHome(fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'deepsleep-hard-'));
    const prev = process.env[HOME_ENV];
    process.env[HOME_ENV] = home;
    try {
      await fn(home);
    } finally {
      if (prev === undefined) delete process.env[HOME_ENV];
      else process.env[HOME_ENV] = prev;
    }
  };
}

test('配置：targetSleepHours / statsDays / pet.basePath 有默认值、有范围、能规范化', () => {
  const d = normalizeConfig({});
  assert.equal(d.targetSleepHours, 7.5);
  assert.equal(d.statsDays, 7);
  assert.equal(d.pet.basePath, '', '默认留空 = 用 pet.js 的内置前缀');

  const c = normalizeConfig({
    targetSleepHours: 9.5,
    statsDays: 30,
    pet: { basePath: '/pet-root/' },
  });
  assert.equal(c.targetSleepHours, 9.5);
  assert.equal(c.statsDays, 30);
  assert.equal(c.pet.basePath, '/pet-root');

  const clamped = normalizeConfig({ targetSleepHours: 99, statsDays: 0, pet: { basePath: 'pet-x' } });
  assert.equal(clamped.targetSleepHours, 16);
  assert.equal(clamped.statsDays, 1);
  assert.equal(clamped.pet.basePath, '/pet-x');

  assert.equal(normalizeConfig({ pet: { basePath: '///' } }).pet.basePath, '');
});

test('输入校验：nap 的 kind / minutes、activity 的 surface 写错都要报错', withHome(async () => {
  const ctx = fakeCtx();
  const dispose = apply(ctx, { pet: { enabled: false }, tickMs: 60_000 });
  try {
    const byName = new Map(ctx._tools.map((t) => [t.name, t]));
    const nap = byName.get('deepsleep_nap');
    const report = byName.get('deepsleep_report');

    await assert.rejects(() => nap.execute({ kind: 'sleep' }), /kind 非法/);
    await assert.rejects(() => nap.execute({ minutes: 0 }), /minutes/);
    await assert.rejects(() => nap.execute({ minutes: 'abc' }), /minutes/);
    await assert.rejects(() => report.execute({ surface: 'grp' }), /surface 非法/);
  } finally {
    dispose();
  }
}));

test('输入校验（正常路径）：大小写/空白宽松、缺省 surface 仍按 private、合法值放行', withHome(async () => {
  const ctx = fakeCtx();
  const dispose = apply(ctx, { pet: { enabled: false }, tickMs: 60_000 });
  try {
    const byName = new Map(ctx._tools.map((t) => [t.name, t]));
    const nap = byName.get('deepsleep_nap');
    const report = byName.get('deepsleep_report');
    const insomnia = byName.get('deepsleep_insomnia');

    const r1 = await report.execute({ surface: 'PRIVATE' });
    assert.match(r1.text, /已记录/);
    const r2 = await report.execute({});
    assert.match(r2.text, /已记录 private/);
    const r3 = await nap.execute({ kind: ' DEEP ' });
    assert.match(r3.text, /夜觉中/);
    await assert.rejects(() => insomnia.execute({ minutes: -5 }), /minutes/);
    await insomnia.execute({ minutes: 30 });
  } finally {
    dispose();
  }
}));

test('状态文件损坏：另存 corrupt 备份 + 日志留痕，按全新状态启动', withHome(async (home) => {
  mkdirSync(join(home, 'deepsleep'), { recursive: true });
  const stateFile = join(home, 'deepsleep', 'state.json');
  writeFileSync(stateFile, '{"phase": "nap", "broken', 'utf8');
  const ctx = fakeCtx();
  const dispose = apply(ctx, { pet: { enabled: false }, tickMs: 60_000 });
  try {
    assert.ok(ctx._logs.some((l) => l.includes('state.json 损坏')), '必须留下损坏日志');
    const files = readdirSync(join(home, 'deepsleep'));
    const corrupt = files.filter((f) => f.startsWith('state.json.corrupt-') && f.endsWith('.json'));
    assert.equal(corrupt.length, 1, '损坏文件要另存一份');
    assert.match(readFileSync(join(home, 'deepsleep', corrupt[0]), 'utf8'), /\{"phase": "nap", "broken/);
    const byName = new Map(ctx._tools.map((t) => [t.name, t]));
    const state = await byName.get('deepsleep_state').execute({});
    assert.equal(state.summary.phase, 'awake', '损坏后按全新（醒着）状态启动');
  } finally {
    dispose();
  }
}));

test('状态文件缺 phase：同样留档 + 告警', withHome(async (home) => {
  mkdirSync(join(home, 'deepsleep'), { recursive: true });
  writeFileSync(join(home, 'deepsleep', 'state.json'), '{"foo": 1}', 'utf8');
  const ctx = fakeCtx();
  const dispose = apply(ctx, { pet: { enabled: false }, tickMs: 60_000 });
  try {
    assert.ok(ctx._logs.some((l) => l.includes('缺少 phase')));
    assert.equal(readdirSync(join(home, 'deepsleep')).filter((f) => f.includes('.corrupt-')).length, 1);
  } finally {
    dispose();
  }
}));

test('读取/写入 state.json 失败：不拦内存状态，但必须写日志', withHome(async (home) => {
  // 让 state.json 变成一个非空目录 → 读失败、rename 写也失败
  const dir = join(home, 'deepsleep', 'state.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'blocker.txt'), 'x', 'utf8');
  const ctx = fakeCtx();
  const dispose = apply(ctx, { pet: { enabled: false }, tickMs: 60_000 });
  try {
    const byName = new Map(ctx._tools.map((t) => [t.name, t]));
    const nap = await byName.get('deepsleep_nap').execute({ minutes: 5, kind: 'nap' });
    assert.match(nap.text, /打盹中/, '写盘失败也不影响内存里的状态');
    assert.ok(ctx._logs.some((l) => l.includes('读取 state.json 失败')), '读失败要留痕');
    assert.ok(ctx._logs.some((l) => l.includes('写入 state.json 失败')), '写盘失败要留痕');
  } finally {
    dispose();
  }
}));

test('statsDays 配置生效：deepsleep_stats 不传 days 时按配置天数统计', withHome(async () => {
  const ctx = fakeCtx();
  const dispose = apply(ctx, { pet: { enabled: false }, tickMs: 60_000, statsDays: 14 });
  try {
    const byName = new Map(ctx._tools.map((t) => [t.name, t]));
    const r = await byName.get('deepsleep_stats').execute({});
    assert.equal(r.week.days, 14);
  } finally {
    dispose();
  }
}));
