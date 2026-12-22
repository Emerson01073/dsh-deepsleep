/**
 * 作息窗口 + 随机抖动（默认关）。
 *
 * 为什么要有：状态机现在是「她自己决定什么时候睡」，但没有窗口时，一旦她忘了睡，
 * 就没有任何兜底。窗口只在她**没有自己决定**的时候生效（`auto` 标记），
 * 她自己 nap/wake 一次就会把控制权拿回去。
 *
 * 跨午夜（23:30 → 07:30）是硬要求：`23:30 > 07:30`，所以不能用简单的数值区间。
 */

/** "HH:MM" → 当天分钟数；非法返回 null。 */
export function parseHm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  return h * 60 + min;
}

function minutesOfDay(now) {
  const d = new Date(now);
  return d.getHours() * 60 + d.getMinutes();
}

/** 现在是否在窗口内（支持跨午夜）。窗口非法时返回 false。 */
export function inSleepWindow(now, { sleepStart, sleepEnd } = {}) {
  const start = parseHm(sleepStart);
  const end = parseHm(sleepEnd);
  if (start === null || end === null || start === end) return false;
  const cur = minutesOfDay(now);
  if (start < end) return cur >= start && cur < end;
  // 跨午夜：23:30 → 07:30 表示 「>= 23:30」或 「< 07:30」
  return cur >= start || cur < end;
}

/**
 * 距离窗口结束还有多少分钟（窗口外返回 0）。
 * 跨午夜时按「明天/今天的那个 end」算。
 */
export function minutesUntilWindowEnd(now, { sleepStart, sleepEnd } = {}) {
  const start = parseHm(sleepStart);
  const end = parseHm(sleepEnd);
  if (start === null || end === null || !inSleepWindow(now, { sleepStart, sleepEnd })) return 0;
  const cur = minutesOfDay(now);
  const diff = end > cur ? end - cur : 24 * 60 - cur + end;
  return Math.max(0, diff);
}

/** 距离窗口开始还有多少分钟（窗口内返回 0）。 */
export function minutesUntilWindowStart(now, { sleepStart, sleepEnd } = {}) {
  const start = parseHm(sleepStart);
  const end = parseHm(sleepEnd);
  if (start === null || end === null) return 0;
  if (inSleepWindow(now, { sleepStart, sleepEnd })) return 0;
  const cur = minutesOfDay(now);
  const diff = start > cur ? start - cur : 24 * 60 - cur + start;
  return Math.max(0, diff);
}

/**
 * 随机抖动：把入睡/醒来的时刻挪开 ±jitter 分钟。
 * 用传入的 random 便于测试；结果按分钟取整。
 */
export function jitterMs(random = Math.random, jitterMinutes = 0) {
  const j = Math.max(0, Number(jitterMinutes) || 0);
  if (!j) return 0;
  const offsetMin = (random() * 2 - 1) * j;
  return Math.round(offsetMin) * 60_000;
}

/**
 * 状态机每秒问一次：窗口该不该接管？
 *
 * @returns {null | {kind:'start-sleep', minutes:number, note:string} | {kind:'end-sleep', reason:string, note:string}}
 */
export function windowAction(state, { now = Date.now(), config = {}, random = Math.random } = {}) {
  const cfg = config.window || {};
  if (cfg.enabled !== true) return null;
  const window = { sleepStart: cfg.sleepStart || '23:30', sleepEnd: cfg.sleepEnd || '07:30' };
  const phase = String(state?.phase || 'awake');
  const auto = state?.auto === true;   // 上一次切换是不是窗口干的
  const inside = inSleepWindow(now, window);

  if (phase === 'awake') {
    if (!inside) return null;
    const startMin = parseHm(window.sleepStart);
    const cur = minutesOfDay(now);
    const minutesIntoWindow = (cur - startMin + 24 * 60) % (24 * 60);
    // 抖动 ±jitter 分钟：把入睡时刻从窗口起点错开，别每天同一分钟断电。
    const jitterMin = Math.round((random() * 2 - 1) * (cfg.jitterMinutes ?? 30));
    const graceMin = cfg.graceMinutes ?? 0;
    if (minutesIntoWindow < graceMin + jitterMin) return null;
    const minutes = minutesUntilWindowEnd(now, window);
    if (minutes <= 0) return null;
    // 夜间窗口（23 点后 / 上午前）兜底睡的是夜觉，不是打盹
    const hour = new Date(now).getHours();
    const sleepKind = hour >= 23 || hour < 11 ? 'deep' : 'nap';
    return { kind: 'start-sleep', minutes, sleepKind, note: '作息窗口' };
  }

  // 在睡：只有窗口开着的时候才自动叫醒她，别把「她自己决定的午觉」提前掐断
  if (!inside && auto) {
    return { kind: 'end-sleep', reason: 'window', note: '作息窗口结束' };
  }
  return null;
}
