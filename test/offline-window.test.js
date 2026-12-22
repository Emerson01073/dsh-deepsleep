import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createSleepState,
  endSleep,
  noteActivity,
  reconcileOffline,
  startSleep,
  summarize,
  wakeBias,
} from '../lib/state.js';
import { inSleepWindow, jitterMs, minutesUntilWindowEnd, windowAction } from '../lib/window.js';

const H = 3600_000;
const T0 = Date.parse('2026-12-12T23:00:00+08:00');

// ── 离线补算 ────────────────────────────────────────────────────────────

test('离线补算：期限已过 → 按闹钟醒来（不是「一直睡到重启」）', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 60 }).state;
  const seen = { ...sleeping, lastSeenAt: T0 + 30 * 60_000 };
  const r = reconcileOffline(seen, { now: T0 + 8 * H });
  assert.equal(r.action, 'woke-by-clock');
  assert.equal(r.state.phase, 'awake');
  assert.equal(r.state.wakeReason, 'clock-offline');
});

test('离线补算：无期限但停机 20 小时 → 睡眠按 12 小时截断，别谎报睡了一整天', () => {
  // 手工造「不设期限」的旧状态：2026-12-12 之后夜觉默认会排自然醒，所以这里不能靠 startSleep 的默认值
  const sleeping = {
    ...startSleep(createSleepState(T0), { now: T0, minutes: 60 }).state,
    phase: 'deep',
    kind: 'deep',
    since: T0,
    until: 0,
    naturalWake: false,
  };
  const seen = { ...sleeping, lastSeenAt: T0 };
  const r = reconcileOffline(seen, { now: T0 + 20 * H, maxSleepHours: 12 });
  assert.equal(r.action, 'capped');
  assert.equal(r.state.phase, 'awake');
  assert.equal(r.state.wakeReason, 'offline-cap');
  const summary = summarize(r.state, T0 + 20 * H);
  assert.equal(summary.sleeping, false);
});

test('离线补算：停机 3 分钟当连续运行；醒着停机只记一笔', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 90 }).state;
  const shortGap = reconcileOffline({ ...sleeping, lastSeenAt: T0 + 60_000 }, { now: T0 + 4 * 60_000 });
  assert.equal(shortGap.action, 'none');
  assert.equal(shortGap.state.phase, 'nap');

  const awake = reconcileOffline({ ...createSleepState(T0), lastSeenAt: T0 }, { now: T0 + 8 * H });
  assert.equal(awake.action, 'awake-gap');
  assert.equal(awake.state.phase, 'awake');
});

test('离线补算：停机期间本该睡却没睡 → 不改状态，睡眠债自然算欠觉', () => {
  const awake = { ...createSleepState(T0), lastSeenAt: T0 };
  const r = reconcileOffline(awake, { now: T0 + 10 * H });
  assert.equal(r.state.phase, 'awake');
  assert.equal(r.state.insomniaCount, 0);
});

// ── 作息窗口 + 抖动 ─────────────────────────────────────────────────────

test('窗口跨午夜：23:30→07:30 在 02:00 算在里面，12:00 不在', () => {
  const window = { sleepStart: '23:30', sleepEnd: '07:30' };
  assert.equal(inSleepWindow(Date.parse('2026-12-13T02:00:00+08:00'), window), true);
  assert.equal(inSleepWindow(Date.parse('2026-12-13T07:29:00+08:00'), window), true);
  assert.equal(inSleepWindow(Date.parse('2026-12-13T07:30:00+08:00'), window), false);
  assert.equal(inSleepWindow(Date.parse('2026-12-13T12:00:00+08:00'), window), false);
  assert.equal(inSleepWindow(Date.parse('2026-12-13T23:45:00+08:00'), window), true);
  assert.equal(minutesUntilWindowEnd(Date.parse('2026-12-13T23:45:00+08:00'), window), 7 * 60 + 45);
});

test('窗口默认关：不会自己动手', () => {
  const state = { ...createSleepState(Date.parse('2026-12-13T01:00:00+08:00')), auto: false };
  assert.equal(windowAction(state, { now: Date.parse('2026-12-13T01:00:00+08:00'), config: {} }), null);
});

test('窗口开：醒着且在窗口内（过了抖动宽限）→ 自动睡到窗口结束，夜间判夜觉', () => {
  const now = Date.parse('2026-12-13T01:00:00+08:00');
  const config = { window: { enabled: true, sleepStart: '23:30', sleepEnd: '07:30', jitterMinutes: 0 } };
  const action = windowAction({ ...createSleepState(now), auto: false }, { now, config, random: () => 0.5 });
  assert.equal(action?.kind, 'start-sleep');
  assert.equal(action.minutes, 6 * 60 + 30);
  assert.equal(action.sleepKind, 'deep', '凌晨窗口兜底睡的是夜觉，不是打盹');
});

test('窗口开：只有「窗口自己让她睡」的才自动叫醒，她手动睡的午觉不掐', () => {
  const now = Date.parse('2026-12-13T09:00:00+08:00');
  const config = { window: { enabled: true, sleepStart: '23:30', sleepEnd: '07:30' } };
  const autoSleep = { ...startSleep(createSleepState(now), { now: now - H, minutes: 600 }).state, auto: true };
  assert.equal(windowAction(autoSleep, { now, config })?.kind, 'end-sleep');

  const manualNap = { ...startSleep(createSleepState(now), { now: now - H, minutes: 600 }).state, auto: false };
  assert.equal(windowAction(manualNap, { now, config }), null);
});

test('抖动：0 分钟不抖；30 分钟落在 ±30 内', () => {
  assert.equal(jitterMs(() => 0.5, 0), 0);
  const min = jitterMs(() => 0, 30) / 60_000;
  const max = jitterMs(() => 1, 30) / 60_000;
  assert.ok(min >= -30 && min <= 30);
  assert.ok(max >= -30 && max <= 30);
  assert.notEqual(min, max);
});

// ── 睡眠惯性 ───────────────────────────────────────────────────────────

test('睡眠惯性：级别越低次数越少，level1 醒后只钝 1 次', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 20 }).state;
  const woke = endSleep(sleeping, { now: T0 + 20 * 60_000, reason: 'called' }).state;
  assert.equal(woke.inertia.level, 1, '睡 20 分钟被叫，迷糊档');
  assert.equal(woke.inertia.remaining, 1, 'level1 只带 1 次困意');
  assert.ok(wakeBias(woke, T0 + 21 * 60_000).level >= 1);

  const first = noteActivity(woke, { now: T0 + 22 * 60_000, surface: 'private' }).state;
  assert.equal(first.inertia, null, '这一次被找后困意褪完');
  assert.equal(wakeBias(first, T0 + 23 * 60_000).level, 0);
});

test('睡眠惯性：醒后超过衰减窗口，困意随时间自行消退（不等交互耗完）', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 20 }).state;
  const woke = endSleep(sleeping, { now: T0 + 20 * 60_000, reason: 'called' }).state;
  assert.ok(woke.inertia.remaining > 0, '刚醒还带着困意');
  // 醒后 40 分钟没再被找：超过 30 分钟惯性窗口，困意自行褪完
  const bias = wakeBias(woke, T0 + 20 * 60_000 + 40 * 60_000);
  assert.equal(bias.level, 0, '醒后超过惯性窗口，困意随时间消退');
  assert.equal(bias.inertiaRemaining, 0);
});

test('睡眠惯性：睡得很浅就醒（本来就烦）带更高的级，次数也更多', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 60 }).state;
  const woke = endSleep(sleeping, { now: T0 + 3 * 60_000, reason: 'called' }).state;
  assert.equal(woke.inertia.level, 3, '只睡了 3 分钟，醒来就是真烦');
  assert.equal(woke.inertia.remaining, 3, 'level3 带 3 次困意');
});
