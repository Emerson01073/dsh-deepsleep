import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULTS,
  createSleepState,
  defaultNapMinutes,
  drowsiness,
  endSleep,
  insomniaActive,
  isDayNapAllowed,
  markInsomnia,
  napMinutesByEnergy,
  noteActivity,
  notePutBack,
  startSleep,
  summarize,
  tickAction,
} from '../lib/state.js';

const T0 = Date.parse('2026-12-12T13:05:00+08:00'); // 午间

test('打盹默认时长按时间给：午间 15 分钟，其他时段短一点', () => {
  assert.equal(defaultNapMinutes(T0), 15);
  const evening = Date.parse('2026-12-12T20:00:00+08:00');
  assert.ok(defaultNapMinutes(evening) < 15);
});

test('白天小睡只在午睡窗放行，傍晚困意峰不盹', () => {
  assert.equal(isDayNapAllowed(Date.parse('2026-12-12T12:30:00+08:00')), true);
  assert.equal(isDayNapAllowed(Date.parse('2026-12-12T10:00:00+08:00')), false);
  assert.equal(isDayNapAllowed(Date.parse('2026-12-12T16:00:00+08:00')), false);
  assert.equal(isDayNapAllowed(Date.parse('2026-12-12T18:00:00+08:00')), false);
});

test('白天打盹封顶 20 分钟：低精力也不放到长盹', () => {
  const low = napMinutesByEnergy(T0, DEFAULTS, 10);
  assert.ok(low <= 20, `低精力打盹 ${low} 分钟不应超过 20`);
  const fresh = napMinutesByEnergy(T0, DEFAULTS, 90);
  assert.ok(fresh <= 15);
});

test('困意坡度：清醒越久 + 欠债越多越困，精力高拉低困意', () => {
  // 刚醒、无债、精力足：困意低
  const fresh = drowsiness({ awakeMs: 30 * 60_000, sleepDebtMin: 0, energy: 90 });
  assert.ok(fresh.drowsy < 30, `清醒 30 分钟精力足，困意 ${fresh.drowsy} 应低`);
  // 醒 6 小时、欠 2 小时债、精力偏低：困意过线
  const tired = drowsiness({ awakeMs: 6 * 3600_000, sleepDebtMin: 120, energy: 35 });
  assert.ok(tired.drowsy >= 55, `醒 6h 欠债 2h，困意 ${tired.drowsy} 应过线`);
  // 同一状态精力充足：困意被压下去
  const well = drowsiness({ awakeMs: 6 * 3600_000, sleepDebtMin: 120, energy: 85 });
  assert.ok(well.drowsy < tired.drowsy);
});

test('她自己决定睡：nap / deep，都带期限与历史', () => {
  const s0 = createSleepState(T0);
  const { state, changed } = startSleep(s0, { now: T0, minutes: 30, kind: 'nap', note: '吃完有点困' });
  assert.equal(changed, true);
  assert.equal(state.phase, 'nap');
  assert.equal(state.until, T0 + 30 * 60_000);
  assert.equal(state.history.at(-1).kind, 'nap');

  // 2026-12-12 起：夜觉默认排「自然醒」（7~9.5 小时），不再是无限睡
  const deep = startSleep(state, { now: T0 + 1000, kind: 'deep' }).state;
  assert.equal(deep.phase, 'deep');
  assert.equal(deep.naturalWake, true, '夜觉不给时长 → 走自然醒');
  const deepMin = Math.round((deep.until - (T0 + 1000)) / 60_000);
  assert.ok(deepMin >= 420 && deepMin <= 570, `自然醒落在 7~9.5 小时，实际 ${deepMin}`);
  // 关掉自然醒才回到旧行为：不设期限
  const openEnded = startSleep(state, { now: T0 + 1000, kind: 'deep', config: { naturalWake: { enabled: false } } }).state;
  assert.equal(openEnded.until, 0, '自然醒关掉时才是真正的不设期限');
});

test('醒了就是醒了：阶段、原因、上次醒的时间都记下来', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 20 }).state;
  const { state, changed } = endSleep(sleeping, { now: T0 + 90_000, reason: 'called' });
  assert.equal(changed, true);
  assert.equal(state.phase, 'awake');
  assert.equal(state.wakeReason, 'called');
  assert.equal(state.lastNapEndAt, T0 + 90_000);
  // 幂等：醒着再醒一次不写历史
  assert.equal(endSleep(state, { now: T0 + 120_000 }).changed, false);
});

test('群聊只记录、不唤醒；私聊清掉桌宠打断计时', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 30 }).state;
  const afterGroup = noteActivity(sleeping, { now: T0 + 1000, surface: 'group' }).state;
  assert.equal(afterGroup.phase, 'nap', '群里说话不能把她弄醒');
  assert.equal(afterGroup.groupAt, T0 + 1000);
  assert.equal(afterGroup.privateAt, 0);

  const interrupted = noteActivity(afterGroup, { now: T0 + 2000, surface: 'pet' }).state;
  assert.ok(interrupted.petInterruptedAt);
  const afterPrivate = noteActivity(interrupted, { now: T0 + 3000, surface: 'private' }).state;
  assert.equal(afterPrivate.petInterruptedAt, 0, '有人私聊她 = 这次打断结束，不用再按回去');
  assert.equal(afterPrivate.phase, 'nap', '叫醒不等于她自己决定醒');
});

test('桌宠被点醒 putBackMs（默认 2 分钟）没人找她就按回睡姿（她不醒）', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 30 }).state;
  const interrupted = noteActivity(sleeping, { now: T0 + 1000, surface: 'pet' }).state;

  assert.equal(tickAction(interrupted, { now: T0 + 1000 + 60_000, config: DEFAULTS }), null, '没到按回时间不动');
  const action = tickAction(interrupted, { now: T0 + 1000 + DEFAULTS.putBackMs, config: DEFAULTS });
  assert.equal(action?.kind, 'put-back');

  const back = notePutBack(interrupted, { now: T0 + 1000 + DEFAULTS.putBackMs }).state;
  assert.equal(back.phase, 'nap', '按回睡姿不等于她醒了');
  assert.equal(back.putBackCount, 1);
  assert.equal(back.petInterruptedAt, 0);
  assert.equal(tickAction(back, { now: T0 + 999_999 }), null);
});

test('打断期间有人私聊她：不再按回睡姿', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 30 }).state;
  const interrupted = noteActivity(sleeping, { now: T0 + 1000, surface: 'pet' }).state;
  const talked = noteActivity(interrupted, { now: T0 + 2000, surface: 'private' }).state;
  assert.equal(tickAction(talked, { now: T0 + 1000 + DEFAULTS.putBackMs + 5000 }), null);
});

test('睡眠到期：由 tick 报告，不在这里自动改状态', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 10 }).state;
  assert.equal(tickAction(sleeping, { now: T0 + 60_000 }), null);
  assert.equal(tickAction(sleeping, { now: T0 + 10 * 60_000 })?.kind, 'expire');
});

test('失眠是状态不是失败：记次数、有期限、摘要里看得见', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 60 }).state;
  const r = markInsomnia(sleeping, { now: T0 + 600_000, minutes: 90 });
  assert.equal(r.state.insomniaCount, 1);
  assert.equal(insomniaActive(r.state, T0 + 601_000), true);
  assert.equal(insomniaActive(r.state, T0 + 600_000 + 90 * 60_000 + 1), false);
  const summary = summarize(r.state, T0 + 602_000);
  assert.equal(summary.insomnia, true);
  assert.equal(summary.sleeping, true);
});

test('摘要是事实，不含人格判断', () => {
  const sleeping = startSleep(createSleepState(T0), { now: T0, minutes: 25 }).state;
  const summary = summarize(sleeping, T0 + 5 * 60_000);
  assert.equal(summary.phase, 'nap');
  assert.equal(summary.asleepMin, 5);
  assert.equal(summary.remainMin, 20);
  assert.equal(summary.putBackCount, 0);
});

test('已经在睡又收到自动上报：不续期、不新开历史段', () => {
  const s0 = startSleep(createSleepState(T0), { now: T0, minutes: 30 }).state;
  const histLen = s0.history.length;
  // 两分钟后桥接又报一次 nap（没给时长）：期限保持原样，history 不增长
  const again = startSleep(s0, { now: T0 + 2 * 60_000, kind: 'nap' }).state;
  assert.equal(again.until, s0.until, '重复自动上报不续期');
  assert.equal(again.history.length, histLen, '重复上报不进 history');
  assert.equal(again.since, s0.since, '入睡起点保持不变');
  // 明确给了时长才算调整
  const adjusted = startSleep(s0, { now: T0 + 2 * 60_000, minutes: 15 }).state;
  assert.notEqual(adjusted.until, s0.until, '明确给时长会调整期限');
});

test('醒着记失眠：直接忽略，不污染 insomniaCount', () => {
  const awake = createSleepState(T0);
  const r = markInsomnia(awake, { now: T0 + 60_000, minutes: 90 });
  assert.equal(r.changed, false);
  assert.equal(r.state.insomniaCount, 0);
  assert.equal(r.state.insomniaUntil, 0);
});

// 桥接靠这两个字段决定「这一觉能不能被我改写」（2026-12-12）：
// 有期限 = 中枢自己会叫她，外人只读；没期限 = 需要外力拉一把。
test('期限是谁定的，摘要要说得清（scheduled / ownAlarm）', () => {
  const own = startSleep(createSleepState(T0), { now: T0, minutes: 30 }).state;
  const s1 = summarize(own, T0 + 60_000);
  assert.equal(s1.scheduled, true);
  assert.equal(s1.ownAlarm, true, '她亲口说了 30 分钟，就是自己的闹钟');

  const natural = startSleep(createSleepState(T0), { now: T0, kind: 'deep' }).state;
  const s2 = summarize(natural, T0 + 60_000);
  assert.equal(s2.scheduled, true, '自然醒也有到期时间');
  assert.equal(s2.ownAlarm, false, '但期限不是她定的（是睡眠周期挑的）');

  const auto = { ...startSleep(createSleepState(T0), { now: T0, minutes: 45 }).state, auto: true };
  assert.equal(summarize(auto, T0 + 60_000).ownAlarm, false, '窗口兜底的也不算她定的');

  const open = startSleep(createSleepState(T0), { now: T0, kind: 'deep', config: { naturalWake: { enabled: false } } }).state;
  const s4 = summarize(open, T0 + 60_000);
  assert.equal(s4.scheduled, false, 'until=0 = 不设期限');
  assert.equal(s4.ownAlarm, false);

  const awake = summarize(endSleep(own, { now: T0 + 120_000, reason: 'self' }).state, T0 + 130_000);
  assert.equal(awake.scheduled, false);
  assert.equal(awake.ownAlarm, false);
  assert.equal(summarize(own, T0).ownAlarm, true);
});
