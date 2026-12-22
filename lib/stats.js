/**
 * 作息统计与睡眠债。
 *
 * 数据来源只有 state.history（睡下 / 醒 / 桌宠被打断 / 按回 / 失眠），不额外记录任何东西 ——
 * 一周左右的 history 就够回答「她这周睡了几个小时、被叫醒几次」。
 *
 * 睡眠债是**参考值**，不是命令：它只用来抬高疲劳基线、让她更容易自己决定去睡，
 * 插件本身永远不会因为「欠债」就强制她睡。
 */

const DAY_MS = 24 * 3600 * 1000;

/** 按天（本地时区）切桶的 key */
function dayKey(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 把 history 重建成「睡眠区间」。
 *
 * 历史里只有进入睡眠和醒来的事件，区间靠配对得到：nap/deep 开一段，wake 收一段。
 * 没有收尾的（比如进程重启时正在睡）按到现在算，但会标 `open:true`，
 * 免得把「重启丢了 wake 事件」算成睡了三天。
 */
export function sleepIntervals(history = [], now = Date.now(), { maxOpenHours = 12 } = {}) {
  const events = (Array.isArray(history) ? history : [])
    .filter((e) => e && Number.isFinite(Number(e.at)))
    .map((e) => ({ at: Number(e.at), kind: String(e.kind ?? '') }))
    .sort((a, b) => a.at - b.at);
  const out = [];
  let open = null;
  for (const ev of events) {
    if (ev.kind === 'nap' || ev.kind === 'deep') {
      if (open) {
        out.push({ ...open, end: ev.at, open: false });
      }
      open = { start: ev.at, kind: ev.kind };
      continue;
    }
    if (ev.kind === 'wake' && open) {
      out.push({ ...open, end: ev.at, open: false });
      open = null;
    }
  }
  if (open) {
    const capped = Math.min(now, open.start + maxOpenHours * 3600_000);
    out.push({ ...open, end: capped, open: true });
  }
  return out;
}

/**
 * 最近 N 天的作息：每天睡了几分钟、醒了几次、被打断几次、失眠几次。
 * @param {object[]} history
 * @param {{now?: number, days?: number, targetHours?: number, offlineRepairRatio?: number}} options
 */
export function weekStats(history = [], { now = Date.now(), days = 7, targetHours = 7.5, offlineRepairRatio = 0.5 } = {}) {
  const from = now - days * DAY_MS;
  const buckets = new Map();
  const ensure = (at) => {
    const key = dayKey(at);
    if (!buckets.has(key)) {
      buckets.set(key, { day: key, sleepMin: 0, offlineMin: 0, naps: 0, wakes: 0, interruptions: 0, putBacks: 0, insomnia: 0 });
    }
    return buckets.get(key);
  };
  for (let i = 0; i < days; i += 1) ensure(from + i * DAY_MS);

  for (const iv of sleepIntervals(history, now)) {
    const end = Math.min(now, iv.end);
    if (end <= from) continue;
    const start = Math.max(iv.start, from);
    if (end <= start) continue;
    // 跨天时按天分摊，别让一次通宵全算到醒来的那天
    let cursor = start;
    while (cursor < end) {
      const bucket = ensure(cursor);
      const d = new Date(cursor);
      const dayEnd = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
      const sliceEnd = Math.min(end, dayEnd);
      bucket.sleepMin += Math.round((sliceEnd - cursor) / 60_000);
      bucket.naps += 1;
      cursor = sliceEnd;
    }
  }

  for (const ev of Array.isArray(history) ? history : []) {
    const at = Number(ev?.at);
    if (!Number.isFinite(at) || at < from) continue;
    const bucket = ensure(at);
    if (ev.kind === 'wake') bucket.wakes += 1;
    else if (ev.kind === 'pet-wake') bucket.interruptions += 1;
    else if (ev.kind === 'put-back') bucket.putBacks += 1;
    else if (ev.kind === 'insomnia') bucket.insomnia += 1;
    else if (ev.kind === 'offline') {
      // 离线段：按「待着休息」折算，不计入真实睡眠时长；抵扣比例由配置给。
      const gapMs = Number(ev.gapMs) || 0;
      bucket.offlineMin += Math.round(gapMs / 60_000);
    }
  }

  const ratio = Math.max(0, Math.min(1, Number.isFinite(Number(offlineRepairRatio)) ? Number(offlineRepairRatio) : 0.5));
  const list = [...buckets.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  const totalSleepMin = list.reduce((sum, d) => sum + d.sleepMin, 0);
  const totalOfflineMin = list.reduce((sum, d) => sum + d.offlineMin, 0);
  const repairMin = Math.round(totalOfflineMin * ratio);
  const totalWakes = list.reduce((sum, d) => sum + d.wakes, 0);
  const totalInterruptions = list.reduce((sum, d) => sum + d.interruptions, 0);
  const totalInsomnia = list.reduce((sum, d) => sum + d.insomnia, 0);
  const targetMin = Math.round(targetHours * 60 * days);
  return {
    days,
    from,
    to: now,
    daily: list,
    totalSleepMin,
    avgSleepMin: Math.round(totalSleepMin / Math.max(1, days)),
    totalOfflineMin,
    offlineRepairMin: repairMin,
    offlineRepairRatio: ratio,
    totalWakes,
    totalInterruptions,
    totalInsomnia,
    targetMin,
    debtMin: Math.max(0, targetMin - totalSleepMin - repairMin),
  };
}

/**
 * 睡眠债 → 疲劳偏置（0~20 点），给情绪轴/提示词用。
 * 只按最近 3 天算：一周的全量债会把一次熬夜拖成一周的蔫。
 */
export function sleepDebtBias(history = [], { now = Date.now(), targetHours = 7.5, offlineRepairRatio = 0.5 } = {}) {
  const recent = weekStats(history, { now, days: 3, targetHours, offlineRepairRatio });
  const shortfallHours = recent.debtMin / 60;
  const bias = Math.max(0, Math.min(20, Math.round(shortfallHours * 2.5)));
  return { bias, shortfallHours: Math.round(shortfallHours * 10) / 10, stats: recent };
}
