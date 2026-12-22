import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSleepState, markInsomnia, noteActivity, notePutBack, startSleep, wakeBias } from '../lib/state.js';
import { sleepDebtBias, sleepIntervals, weekStats } from '../lib/stats.js';

const DAY = 24 * 3600_000;
const T0 = Date.parse('2026-12-08T23:30:00+08:00');

function night(history, startAt, hours, wakeAt) {
  history.push({ at: startAt, kind: 'deep', note: '' });
  history.push({ at: startAt + hours * 3600_000, kind: wakeAt || 'wake', note: '' });
}

test('作息：按天分摊，通宵不会全算在醒来那天', () => {
  const history = [];
  night(history, T0, 8);                      // 23:30 睡到 07:30
  const stats = weekStats(history, { now: T0 + 9 * 3600_000, days: 2 });
  const sleepMin = stats.daily.reduce((s, d) => s + d.sleepMin, 0);
  assert.equal(sleepMin, 480);
  const first = stats.daily.find((d) => d.day === '2026-12-08');
  const second = stats.daily.find((d) => d.day === '2026-12-09');
  assert.ok(first.sleepMin >= 25 && first.sleepMin <= 35, '23:30-24:00 只算 30 分钟到当天');
  assert.ok(second.sleepMin >= 440, '其余 450 分钟落在第二天');
});

test('作息：睡了几小时、被叫醒几次、被打断几次都能数出来', () => {
  const history = [
    { at: T0, kind: 'nap' },
    { at: T0 + 25 * 60_000, kind: 'pet-wake' },
    { at: T0 + 30 * 60_000, kind: 'put-back' },
    { at: T0 + 40 * 60_000, kind: 'insomnia' },
    { at: T0 + 60 * 60_000, kind: 'wake', note: 'clock' },
    { at: T0 + 5 * 3600_000, kind: 'deep' },
    { at: T0 + 8 * 3600_000, kind: 'wake', note: 'self' },
  ];
  const stats = weekStats(history, { now: T0 + 9 * 3600_000, days: 3 });
  assert.equal(stats.totalWakes, 2);
  assert.equal(stats.totalInterruptions, 1);
  assert.equal(stats.totalInsomnia, 1);
  assert.equal(stats.totalSleepMin, 60 + 180);
  assert.equal(Math.round(stats.avgSleepMin), 80);
});

test('睡眠债：按最近 3 天算，且给出疲劳偏置上限', () => {
  const history = [];
  night(history, T0, 4);                       // 只睡 4 小时
  const { bias, shortfallHours, stats } = sleepDebtBias(history, { now: T0 + 5 * 3600_000, targetHours: 7.5 });
  assert.equal(stats.days, 3);
  assert.ok(shortfallHours > 0);
  assert.ok(bias > 0 && bias <= 20, '偏置必须封顶，别把一次熬夜放大成永久蔫');
});

test('没睡的区间不会被算出来（进程重启丢了 wake 事件也不会算成睡了三天）', () => {
  const history = [{ at: T0, kind: 'deep' }];
  const intervals = sleepIntervals(history, T0 + 48 * 3600_000, { maxOpenHours: 12 });
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].open, true);
  assert.equal(intervals[0].end - intervals[0].start, 12 * 3600_000);
});

test('离线折算：离线段按比例抵睡眠债，不当真实睡眠', () => {
  // 停机 2 小时（120 分钟），期间没记任何睡眠
  const history = [{ at: T0 + 3 * 3600_000, kind: 'offline', gapMs: 2 * 3600_000 }];

  const half = weekStats(history, { now: T0 + 4 * 3600_000, days: 1, targetHours: 7.5, offlineRepairRatio: 0.5 });
  assert.equal(half.totalOfflineMin, 120);
  assert.equal(half.offlineRepairMin, 60, '一半抵缺觉');
  assert.equal(half.totalSleepMin, 0, '离线不计入真实睡眠');
  assert.equal(half.debtMin, 450 - 60);

  const none = weekStats(history, { now: T0 + 4 * 3600_000, days: 1, targetHours: 7.5, offlineRepairRatio: 0 });
  assert.equal(none.offlineRepairMin, 0);
  assert.equal(none.debtMin, 450, '比例为 0 时不抵扣');
});

test('起床气分级：睡得短→烦，被打断多次→真烦，睡够且没打断→没事', () => {
  const slept = startSleep(createSleepState(T0), { now: T0, minutes: 90, kind: 'nap' }).state;

  // 睡了 60 分钟、没被打断：不该有起床气
  assert.equal(wakeBias(slept, T0 + 60 * 60_000).level, 0);

  // 刚睡着就被叫
  const short = wakeBias(slept, T0 + 5 * 60_000);
  assert.equal(short.level, 3);
  assert.ok(short.reasons.includes('刚睡着就被叫'));

  // 被打断过 → 至少 2 级
  const interrupted = notePutBack(noteActivity(slept, { now: T0 + 20 * 60_000, surface: 'pet' }).state, { now: T0 + 25 * 60_000 }).state;
  assert.ok(wakeBias(interrupted, T0 + 30 * 60_000).level >= 1);

  // 失眠过两次 → 3 级
  let insomnia = markInsomnia(slept, { now: T0 + 30 * 60_000 }).state;
  insomnia = markInsomnia(insomnia, { now: T0 + 40 * 60_000 }).state;
  assert.equal(wakeBias(insomnia, T0 + 45 * 60_000).level, 3);
});
