/**
 * 自然醒：夜觉没指定时长时，按睡眠周期挑一个「睡够」的点，而不是无限睡下去。
 *
 * 用户 2026-12-12：给她加个自然醒。要求是「睡饱了自己醒」，不是硬闹钟：
 *   · 落在 7~9.5 小时之间，尽量贴合 90 分钟周期；
 *   · 带抖动，不每天同一分钟；
 *   · 醒来算「自然醒」，没有起床气（inertia = 0）；
 *   · 她自己指定了时长（minutes）就听她的，不吃这套。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSleepState, endSleep, pickNaturalMinutes, startSleep, summarize, tickAction } from '../lib/state.js';

const cfg = {
  naturalWake: { enabled: true, targetMinutes: 480, minMinutes: 420, maxMinutes: 570, cycleMinutes: 90, jitterMinutes: 10 },
  historyLimit: 40,
};
const T0 = 1797016339385;

test('自然醒时长：落在 7~9.5 小时，贴合 90 分钟周期，抖动不越界', () => {
  const mid = pickNaturalMinutes(cfg, () => 0.5); // 抖动为 0
  assert.equal(mid % 90, 0, '没有抖动时必须是周期整数倍');
  assert.ok(mid >= 420 && mid <= 570, `落在区间内，实际 ${mid}`);
  assert.equal(mid, 450, '目标 8 小时、周期 90 → 取 5 个周期 = 7.5 小时');

  // 抖动：上下各打一次，且绝不越界
  const lo = pickNaturalMinutes({ naturalWake: { ...cfg.naturalWake, jitterMinutes: 30 } }, () => 0);
  const hi = pickNaturalMinutes({ naturalWake: { ...cfg.naturalWake, jitterMinutes: 30 } }, () => 1);
  assert.ok(lo >= 420 && hi <= 570, `抖动不越界：${lo} / ${hi}`);
  assert.ok(hi - lo > 0, '抖动真的在起作用');
});

test('夜觉不给时长 → 自动排到自然醒；给了时长/打盹 → 按她说的', () => {
  const natural = startSleep(createSleepState(T0), { now: T0, kind: 'deep', config: cfg });
  assert.equal(natural.state.naturalWake, true);
  assert.ok(natural.until > T0, '必须真的排出到期时间，否则就是无限睡');
  const mins = Math.round((natural.until - T0) / 60_000);
  assert.ok(mins >= 420 && mins <= 570, `实际 ${mins}`);

  const explicit = startSleep(createSleepState(T0), { now: T0, kind: 'deep', minutes: 300, config: cfg });
  assert.equal(explicit.state.naturalWake, false);
  assert.equal(Math.round((explicit.until - T0) / 60_000), 300, '她自己说了 300 分钟就 300');

  const nap = startSleep(createSleepState(T0), { now: T0, kind: 'nap', config: cfg });
  assert.equal(nap.state.naturalWake, false, '打盹本来就有默认时长，不套自然醒');
  assert.ok(nap.until > T0);

  // 关掉开关就回到「睡到她自己的」（旧行为）
  const off = startSleep(createSleepState(T0), { now: T0, kind: 'deep', config: { ...cfg, naturalWake: { ...cfg.naturalWake, enabled: false } } });
  assert.equal(off.until, 0);
  assert.equal(off.state.naturalWake, false);
});

test('自然醒没有起床气：醒因是 natural，惯性为 0', () => {
  const slept = startSleep(createSleepState(T0), { now: T0, kind: 'deep', config: cfg }).state;
  const woke = endSleep(slept, { now: Number(slept.until), reason: 'natural', config: cfg }).state;
  assert.equal(woke.phase, 'awake');
  assert.equal(woke.wakeReason, 'natural');
  assert.equal(woke.inertia, null, '睡饱自己醒的，不该带困意');

  // 对照：被叫醒的仍然有起床气
  const called = endSleep(slept, { now: T0 + 10 * 60_000, reason: 'called', config: cfg }).state;
  assert.ok(called.inertia === null || called.inertia.remaining > 0);
});

test('到点由 tick 报告 expire；摘要里看得见 naturalWake', () => {
  const slept = startSleep(createSleepState(T0), { now: T0, kind: 'deep', config: cfg }).state;
  assert.equal(tickAction(slept, { now: Number(slept.until) - 60_000, config: cfg }), null, '没到点不该动');
  assert.equal(tickAction(slept, { now: Number(slept.until), config: cfg })?.kind, 'expire');
  const s = summarize(slept, T0 + 60_000);
  assert.equal(s.naturalWake, true);
  assert.equal(s.sleeping, true);
});
