/**
 * 纯状态机：不碰文件、不碰网络、不碰宿主。
 *
 * 这里是「她睡着了吗」的唯一真相，桌宠和 QQ 桥接都只读它。
 * 设计约束（来自用户 2026-12-12 的要求）：
 *   · 睡不睡、打不打盹由她自己决定 —— 外部只能 `startSleep` / `endSleep`，不能强制；
 *   · 私聊可以把她弄醒（她自己决定醒不醒），群聊永远不唤醒；
 *   · 桌宠被点醒后如果 putBackMs（默认 2 分钟）内没人私聊她，桌宠回到睡姿，但**她的睡眠状态不变**；
 *   · 失眠是一种状态，不是失败：记下来，交给桥接往情绪/疲劳上算。
 *
 * 状态全部是普通 JSON，能直接写盘、直接进接口返回值。
 */

export const PHASES = ['awake', 'nap', 'deep'];

export const DEFAULTS = {
  /** 桌宠被点醒后多久没有私聊动静就按回睡姿（毫秒） */
  // 用户 2026-12-12：5 分钟太长，压到 2 分钟（桌宠被点起来后更快回到睡姿）
  putBackMs: 2 * 60_000,
  /** 打盹的默认长度（分钟）（2026-12-17 调平缓白天曲线：25→15，白天短盹，长睡留给夜间 deep） */
  napMinutes: 15,
  /** 夜觉的默认长度（分钟）；0 = 不设期限。有 naturalWake 时由它决定长度 */
  deepMinutes: 0,
  /**
   * 自然醒（用户 2026-12-12 要求）：夜觉没指定时长时，按睡眠周期挑一个「睡够」的点，
   * 而不是无限睡下去或硬闹钟。周期 90 分钟、目标 8 小时、抖动 ±10 分钟 → 落在 7.5~7.7 小时附近。
   */
  naturalWake: {
    enabled: true,
    targetMinutes: 480,
    minMinutes: 420,
    maxMinutes: 570,
    cycleMinutes: 90,
    jitterMinutes: 10,
  },
  /** 历史保留条数 */
  historyLimit: 40,
  /**
   * 睡眠惯性的时间衰减窗口（毫秒）：醒后超过这段时间就算没被反复找，
   * 困意也随时间自行消退（现实里醒后 15~30 分钟迟钝逐渐退掉），不等交互次数耗完。
   */
  inertiaDecayMs: 30 * 60_000,
  /**
   * 惯性剩余次数按级别分级（2026-12-13）：level 1 迷糊 → 1 次，level 2 不耐烦 → 2 次，
   * level 3 真烦 → 3 次。睡得越短/被打断/失眠，醒后越钝，带困意的回合越多。
   */
  inertiaTurnsByLevel: [1, 2, 3],
  /** 离线时长折算进睡眠债的抵扣比例（0~1）：离线算「待着休息」，按一半抵缺觉，不当真实睡眠。 */
  offlineRepairRatio: 0.5,
};

/** 按惯性级别取剩余次数；级别越钝、次数越多。 */
function inertiaTurnsForLevel(level, config) {
  const table = Array.isArray(config?.inertiaTurnsByLevel) && config.inertiaTurnsByLevel.length
    ? config.inertiaTurnsByLevel
    : DEFAULTS.inertiaTurnsByLevel;
  const idx = Math.max(1, Math.min(table.length, Number(level) || 1)) - 1;
  return Math.max(1, Number(table[idx]) || Number(level) || 1);
}

function clampMinutes(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}

/** 默认时区按本机：午睡 12~15 点按基准，其余白天 ×0.8（2026-12-17：基准 15，白天短盹）。 */
export function defaultNapMinutes(now = Date.now(), config = DEFAULTS) {
  const hour = new Date(now).getHours();
  if (hour >= 12 && hour < 15) return clampMinutes(config.napMinutes ?? 15, 15, 5, 120);
  return clampMinutes(Math.round((config.napMinutes ?? 15) * 0.8), 12, 5, 120);
}

/**
 * 打盹时长按当前精力值（energy 0~100）推算（2026-12-13）：
 * 精力越低越困，打盹越长；精力足就短打盹。以配置的 napMinutes 为「中等精力基准」上下浮动。
 *   · energy ≤ 20  → 1.6× 基准（很困，长盹，封顶 120 分钟）
 *   · energy ≥ 80  → 0.5× 基准（很精神，短盹，保底 5 分钟）
 *   · 中间线性插值。
 * 读不到精力（NaN/空）就回退 defaultNapMinutes，行为与旧版一致。
 * 2026-12-17 现实曲线：白天小睡封顶 20 分钟（避免进入深睡醒后昏沉），长盹只留给夜间 deep。
 */
export function napMinutesByEnergy(now = Date.now(), config = DEFAULTS, energy) {
  const base = Number(config.napMinutes ?? 15);
  const n = Number(energy);
  if (!Number.isFinite(n)) return defaultNapMinutes(now, config);
  const e = Math.max(0, Math.min(100, n));
  const factor = e <= 20 ? 1.6 : e >= 80 ? 0.5 : 1.15 - (e - 20) * (0.65 / 60);
  return clampMinutes(Math.round(base * factor), 5, 5, 20);
}

/**
 * 白天小睡是否允许（现实节律，2026-12-17）：
 *   · 只在午间 11:00~15:00 放行白天 nap（顶多午睡）；
 *   · 傍晚 17:00~19:00 的困意小峰不安排小睡，否则挤掉夜间睡意；
 *   · 其余白天时段（上午 / 下午晚段）不自动小睡。
 * 夜间 deep（23 点后~清晨）不受此限，由调用方按 kind 判断。
 */
export function isDayNapAllowed(now = Date.now()) {
  const hour = new Date(now).getHours();
  if (hour >= 11 && hour < 15) return true; // 午睡窗
  if (hour >= 17 && hour < 19) return false; // 傍晚困意峰：不盹
  return false;
}

/**
 * 困意坡度（0~100，2026-12-17）：现实里困意由「清醒时长（腺苷）+ 睡眠债」连续累积，
 * 纯空闲/安静不构成入睡理由。bridge 只把它作为自动入睡的必要条件之一，不强制她睡。
 *
 * @param {object} opts
 * @param {number} opts.awakeMs  当前已清醒时长（毫秒）；读不到传 0
 * @param {number} opts.sleepDebtMin 近 3 天睡眠债（分钟）；读不到传 0
 * @param {number} opts.energy   精力 0~100（feiyu 或本地推算）；读不到传 null
 * @returns {{ drowsy: number, awakeMin: number, debtMin: number, allowAutoNap: boolean }}
 */
export function drowsiness({ awakeMs = 0, sleepDebtMin = 0, energy = null } = {}) {
  const awakeMin = Math.max(0, Math.round(Number(awakeMs) / 60_000));
  const debtMin = Math.max(0, Number(sleepDebtMin) || 0);
  // 清醒坡度：醒 4 小时走到 50 分、8 小时封顶 80；睡眠债：每欠 1 小时 +15 分，封顶 30。
  const awakeScore = Math.min(80, Math.round((awakeMin / 240) * 50));
  const debtScore = Math.min(30, Math.round((debtMin / 60) * 15));
  let drowsy = awakeScore + debtScore;
  // 精力修正：精力高拉低困意（≥80 压到 30 以下），精力低抬高。读不到精力不修正。
  const e = Number(energy);
  if (Number.isFinite(e)) {
    const clampE = Math.max(0, Math.min(100, e));
    drowsy = Math.round(drowsy * (1 - (clampE - 50) / 100));
  }
  drowsy = Math.max(0, Math.min(100, drowsy));
  // 自动白天小睡门槛：困意 ≥55，且当前时段允许白天 nap。
  const allowAutoNap = drowsy >= 55 && isDayNapAllowed(Date.now());
  return { drowsy, awakeMin, debtMin, allowAutoNap };
}

export function createSleepState(now = Date.now()) {
  return {
    phase: 'awake',
    since: now,
    until: 0,
    kind: '',
    wakeReason: '',
    /** 最近一次「有人私聊她」的时间；群聊不算，写进 groupAt 只作记录 */
    privateAt: 0,
    groupAt: 0,
    /** 最近一次桌宠被点醒 / 被第三方接管的时间 */
    petInterruptedAt: 0,
    /** 被打断后又按回睡姿的次数（一晚上被点醒好几次时看得出来） */
    putBackCount: 0,
    /** 失眠：记录到什么时候为止，以及本次睡眠里第几次 */
    insomniaUntil: 0,
    insomniaCount: 0,
    lastNapEndAt: 0,
    /** 这一次睡是「自然醒」定的长度（不是她自己指定的时长），醒来时不需要起床气 */
    naturalWake: false,
    /** [{at, kind:'nap'|'deep'|'wake'|'pet-wake'|'put-back'|'insomnia', note}] */
    history: [],
    updatedAt: now,
  };
}

function pushHistory(state, entry, limit) {
  const history = Array.isArray(state.history) ? state.history : [];
  const next = [...history, entry].slice(-Math.max(1, limit));
  return next;
}

function normalizeKind(kind) {
  return kind === 'deep' ? 'deep' : 'nap';
}

/**
 * 自然醒的时长（分钟）：按睡眠周期取整，再加一点抖动，避免每天卡在同一分钟醒。
 *
 * @param {object} config 插件配置
 * @param {() => number} rng 随机源（测试注入）
 */
export function pickNaturalMinutes(config = DEFAULTS, rng = Math.random) {
  const n = config?.naturalWake && typeof config.naturalWake === 'object' ? config.naturalWake : DEFAULTS.naturalWake;
  const cycle = clampMinutes(n.cycleMinutes, 90, 30, 180);
  const minM = clampMinutes(n.minMinutes, 420, cycle, 24 * 60);
  const maxM = clampMinutes(n.maxMinutes, 570, minM, 24 * 60);
  const target = clampMinutes(n.targetMinutes, 480, minM, maxM);
  const jitter = clampMinutes(n.jitterMinutes, 10, 0, 60);
  const lo = Math.ceil(minM / cycle);
  const hi = Math.max(lo, Math.floor(maxM / cycle));
  const cycles = Math.min(hi, Math.max(lo, Math.round(target / cycle)));
  const wobble = jitter > 0 ? Math.round((rng() * 2 - 1) * jitter) : 0;
  return Math.min(maxM, Math.max(minM, cycles * cycle + wobble));
}

/**
 * 她自己决定睡下。已经在睡时只延长/换种类，不重开一段历史。
 * @returns {{state: object, changed: boolean}}
 */
export function startSleep(state, { now = Date.now(), minutes, energy, kind = 'nap', note = '', config = DEFAULTS } = {}) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  const nextKind = normalizeKind(kind);
  const specified = minutes !== undefined && minutes !== null;
  const energyRaw = Number.isFinite(Number(energy)) ? Number(energy) : Number(base.energy);
  const energyNow = Number.isFinite(energyRaw) ? Math.max(0, Math.min(100, energyRaw)) : 50;
  // 已经在睡、又收到一次自动/桥接上报：不续期、不新开一段历史，避免 history 被重复 nap 撑大、
  // 睡眠区间被第二条 nap 切碎（2026-12-12 实测）。明确给了时长才算调整。
  if (base.phase === nextKind && !specified) {
    return { state: base, changed: false, until: base.until };
  }
  const natural = nextKind === 'deep' && !specified && config.naturalWake?.enabled !== false;
  // 打盹未指定时长：按当前精力推算（低精力长盹、高精力短盹）；夜觉仍走自然醒/固定时长。
  const fallback = nextKind === 'deep' ? (config.deepMinutes ?? 0) : napMinutesByEnergy(now, config, energyNow);
  const mins = natural
    ? pickNaturalMinutes(config)
    : (specified ? clampMinutes(minutes, fallback, 1, 24 * 60) : fallback);
  const until = mins > 0 ? now + mins * 60_000 : 0;
  const changed = base.phase !== nextKind || base.until !== until;
  const next = {
    ...base,
    phase: nextKind,
    since: base.phase === nextKind ? base.since : now,
    until,
    kind: nextKind,
    energy: Number.isFinite(energyNow) ? energyNow : base.energy,
    naturalWake: natural,
    wakeReason: '',
    petInterruptedAt: 0,
    putBackCount: base.phase === nextKind ? base.putBackCount : 0,
    updatedAt: now,
    // 只在新开一段睡眠时记账；同相位重复上报不进 history
    history: base.phase === nextKind
      ? base.history
      : pushHistory(base, { at: now, kind: nextKind, note: String(note ?? '').slice(0, 200) }, config.historyLimit ?? 40),
  };
  return { state: next, changed, until };
}

/**
 * 醒来（她自己决定、或闹钟到点）。
 * @param {object} state
 * @param {{now?: number, reason?: string, config?: object}} options
 */
export function endSleep(state, { now = Date.now(), reason = 'self', config = DEFAULTS } = {}) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  if (base.phase === 'awake') return { state: base, changed: false };
  // 睡眠惯性：醒来后头 1~2 次「有人找她」仍带着困意，之后自动恢复。
  // 自然醒例外：自己睡饱醒的，没有起床气。
  const natural = String(reason ?? '') === 'natural';
  const inertiaLevel = natural ? 0 : Math.min(3, Number(wakeBias(base, now).level) || 0);
  const turns = inertiaLevel > 0 ? inertiaTurnsForLevel(inertiaLevel, config) : 0;
  const next = {
    ...base,
    phase: 'awake',
    until: 0,
    wakeReason: String(reason ?? 'self').slice(0, 80),
    lastNapEndAt: now,
    petInterruptedAt: 0,
    inertia: inertiaLevel > 0 ? { level: inertiaLevel, remaining: turns, since: now } : null,
    updatedAt: now,
    history: pushHistory(base, { at: now, kind: 'wake', note: String(reason ?? '').slice(0, 200) }, config.historyLimit ?? 40),
  };
  return { state: next, changed: true };
}

/**
 * 有人说话 / 桌宠被点 / 第三方接管。**只记录，不决定**：
 * 醒不醒是她的判断，插件只回答「现在该不该把桌宠按回睡姿」。
 */
export function noteActivity(state, { now = Date.now(), surface = 'private', config = DEFAULTS } = {}) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  if (surface === 'group') {
    return { state: { ...base, groupAt: now, updatedAt: now }, changed: false };
  }
  if (surface === 'bili') {
    // B站/其它平台的活动：只记录，不参与唤醒判断（睡眠系统只管「要不要叫她」）。
    return { state: { ...base, biliAt: now, updatedAt: now }, changed: false };
  }
  if (surface === 'pet') {
    // 桌宠被点醒：她自己还在睡，只是桌宠的姿态被打断了。
    if (base.phase === 'awake') return { state: base, changed: false };
    const next = {
      ...base,
      petInterruptedAt: now,
      updatedAt: now,
      history: pushHistory(base, { at: now, kind: 'pet-wake', note: '' }, config.historyLimit ?? 40),
    };
    return { state: next, changed: true };
  }
  // private / other：有人私聊她 —— 这一次「打断」结束，桌宠不用再被按回去。
  // 睡眠惯性也在这里消耗：每被找一次就恢复一档，最多两次就完全清醒。
  const left = base.inertia ? Number(base.inertia.remaining) - 1 : 0;
  const inertia = left > 0
    ? { level: Number(base.inertia.level) || 1, remaining: left, since: Number(base.inertia.since) || now }
    : null;
  const next = {
    ...base,
    privateAt: now,
    petInterruptedAt: 0,
    inertia,
    updatedAt: now,
  };
  return { state: next, changed: true };
}

/** 她自述睡不着：记一笔，交给上层往情绪/疲劳上算。醒着不记（失眠只发生在躺下/睡着时）。 */
export function markInsomnia(state, { now = Date.now(), minutes = 60, config = DEFAULTS } = {}) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  if (base.phase === 'awake') return { state: base, changed: false, until: 0 };
  const until = now + clampMinutes(minutes, 60, 5, 12 * 60) * 60_000;
  const next = {
    ...base,
    insomniaUntil: until,
    insomniaCount: (Number(base.insomniaCount) || 0) + 1,
    updatedAt: now,
    history: pushHistory(base, { at: now, kind: 'insomnia', note: '' }, config.historyLimit ?? 40),
  };
  return { state: next, changed: true, until };
}

export function insomniaActive(state, now = Date.now()) {
  return Number(state?.insomniaUntil) > now;
}

/**
 * 定时器每秒问一次：现在要不要动桌宠？
 *
 * 两种动作：
 *   · 'put-back'：桌宠被点醒超过 putBackMs 且期间没人私聊她 → 按回睡姿；
 *   · 'expire'  ：她自己设的睡眠到期 → 该叫醒她了（真正的唤醒由上层决定，插件只报告）。
 */
export function tickAction(state, { now = Date.now(), config = DEFAULTS } = {}) {
  if (!state || !PHASES.includes(state.phase) || state.phase === 'awake') return null;
  if (state.until && now >= state.until) return { kind: 'expire', at: now };
  const interruptedAt = Number(state.petInterruptedAt) || 0;
  const putBackMs = Math.max(30_000, Number(config.putBackMs) || DEFAULTS.putBackMs);
  if (interruptedAt && now - interruptedAt >= putBackMs && (Number(state.privateAt) || 0) < interruptedAt) {
    return { kind: 'put-back', at: now };
  }
  return null;
}

/** put-back 之后记账（桌宠又睡了，但她仍在睡）。 */
export function notePutBack(state, { now = Date.now(), config = DEFAULTS } = {}) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  const next = {
    ...base,
    petInterruptedAt: 0,
    putBackCount: (Number(base.putBackCount) || 0) + 1,
    updatedAt: now,
    history: pushHistory(base, { at: now, kind: 'put-back', note: '' }, config.historyLimit ?? 40),
  };
  return { state: next, changed: true };
}

/** 给接口/提示词用的一句话摘要（不要在这里写人格，只写事实）。 */
export function summarize(state, now = Date.now()) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  const sleeping = base.phase !== 'awake';
  const remainMin = base.until ? Math.max(0, Math.round((base.until - now) / 60_000)) : null;
  return {
    phase: base.phase,
    sleeping,
    since: base.since,
    until: base.until || null,
    remainMin,
    asleepMin: sleeping ? Math.max(0, Math.round((now - base.since) / 60_000)) : 0,
    interrupted: Boolean(base.petInterruptedAt),
    interruptedForSec: base.petInterruptedAt ? Math.max(0, Math.round((now - base.petInterruptedAt) / 1000)) : 0,
    putBackCount: Number(base.putBackCount) || 0,
    naturalWake: base.naturalWake === true,
    insomnia: insomniaActive(base, now),
    insomniaCount: Number(base.insomniaCount) || 0,
    // 睡眠惯性：醒来后还剩几次「有人找她」会带着困意
    inertia: Number(base.inertia?.remaining) || 0,
    inertiaLevel: Number(base.inertia?.level) || 0,
    // 窗口标记：是不是窗口自动让她睡的（她手动 nap/wake 会把它清掉）
    auto: base.auto === true,
    // 期限是谁定的（2026-12-12）：`scheduled` = 这一觉有到期时间（中枢会自己叫她）；
    // `ownAlarm` = 那个期限是她亲口说的（不是自然醒挑的，也不是窗口兜底）。
    // 桥接靠这两个字段判断「这一觉能不能被我改写」——有期限就只读，绝不替她叫醒。
    scheduled: sleeping && Number(base.until) > 0,
    ownAlarm: sleeping && Number(base.until) > 0 && base.naturalWake !== true && base.auto !== true,
    wakeReason: base.wakeReason || '',
    lastNapEndAt: base.lastNapEndAt || 0,
    // 已清醒时长（分钟）：醒着时从上次醒算，睡着时按 0 交桥接判断。
    awakeMin: sleeping ? 0 : Math.max(0, Math.round((now - (Number(base.lastNapEndAt) || now)) / 60_000)),
  };
}

/**
 * 起床气分级（0=没事，1=迷糊，2=不耐烦，3=真烦）。
 *
 * 只根据**事实**给梯度：睡了多久、被打断几次、有没有失眠。
 * 它不改她的语气，也不强制任何行为 —— 桥接把它喂进唤醒提示词，
 * 具体说什么仍然是她的判断（人格卡负责口径）。
 */
export function wakeBias(state, now = Date.now()) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  if (base.phase === 'awake') {
    // 醒了但惯性还在：头几次被找还是迷糊，逐次降级。
    let left = Number(base.inertia?.remaining) || 0;
    // 时间衰减（2026-12-13）：醒后超过惯性窗口，就算没被反复找，困意也自行消退。
    const wakeAt = Number(base.inertia?.since) || Number(base.lastNapEndAt) || now;
    if (left > 0 && now - wakeAt > Number(DEFAULTS.inertiaDecayMs)) left = 0;
    if (left > 0) {
      return {
        level: Math.max(1, Math.min(3, Number(base.inertia.level) || 1)),
        reasons: [`刚被叫醒（还剩 ${left} 次）`],
        sleptMin: 0,
        putBackCount: 0,
        insomnia: false,
        inertiaRemaining: left,
      };
    }
    return { level: 0, reasons: [], sleptMin: 0, putBackCount: 0, insomnia: false, inertiaRemaining: 0 };
  }
  const sleptMin = Math.max(0, Math.round((now - Number(base.since || now)) / 60_000));
  const putBackCount = Number(base.putBackCount) || 0;
  const insomnia = insomniaActive(base, now);
  const insomniaCount = Number(base.insomniaCount) || 0;
  const reasons = [];
  if (sleptMin < 15) reasons.push('刚睡着就被叫');
  if (putBackCount > 0) reasons.push(`被点醒过 ${putBackCount} 次`);
  if (insomnia) reasons.push('还在失眠');
  let level = 0;
  if (sleptMin >= 45 && putBackCount === 0 && !insomnia) level = 0;
  else if (sleptMin < 10 || putBackCount >= 2 || insomniaCount >= 2) level = 3;
  else if (sleptMin < 20 || putBackCount >= 1 || insomnia) level = 2;
  else level = 1;
  return { level, reasons, sleptMin, putBackCount, insomnia };
}

/**
 * 离线补算（2026-12-12）：进程停过一段时间，重启时不能把「停机」当成「她在睡」。
 *
 * 规则：
 *   · 停机 < 5 分钟：当连续运行，什么都不做（正常重启的抖动不算缺觉）。
 *   · 停机时她在睡、且期限已过：按闹钟到点醒来（wakeReason=clock-offline）。
 *   · 停机时她在睡、但没设期限/期限还没到：最多补到 min(now, since+maxSleepHours)，
 *     超出部分不再算睡眠 —— 否则关一晚机器，第二天显示「她睡了 9 小时」。
 *   · 停机期间本该睡却没睡（醒着）：什么都不改，睡眠债自然会把它算成欠觉（缺觉就按缺觉算）。
 *
 * @returns {{state:object, changed:boolean, gapMs:number, action:string}}
 */
export function reconcileOffline(state, { now = Date.now(), config = DEFAULTS, maxSleepHours = 12 } = {}) {
  const base = state && PHASES.includes(state.phase) ? state : createSleepState(now);
  const seenAt = Number(base.lastSeenAt) || 0;
  if (!seenAt) return { state: { ...base, lastSeenAt: now }, changed: true, gapMs: 0, action: 'first-seen' };
  const gapMs = Math.max(0, now - seenAt);
  if (gapMs < Number(config.offlineMinGapMs ?? 5 * 60_000)) {
    return { state: { ...base, lastSeenAt: now }, changed: true, gapMs, action: 'none' };
  }
  const hours = Math.round((gapMs / 3600_000) * 10) / 10;
  const note = `离线 ${hours}h`;

  if (base.phase === 'awake') {
    return {
      state: { ...base, lastSeenAt: now, history: pushHistory(base, { at: now, kind: 'offline', note, gapMs }, config.historyLimit ?? 40) },
      changed: true,
      gapMs,
      action: 'awake-gap',
    };
  }

  const until = Number(base.until) || 0;
  const maxEnd = Number(base.since || now) + Math.max(1, Number(maxSleepHours)) * 3600_000;
  if (until && now >= until) {
    const ended = endSleep(base, { now: Math.min(now, until + 1000), reason: 'clock-offline', config });
    return {
      state: { ...ended.state, lastSeenAt: now, history: pushHistory(ended.state, { at: now, kind: 'offline', note, gapMs }, config.historyLimit ?? 40) },
      changed: true,
      gapMs,
      action: 'woke-by-clock',
    };
  }
  if (now > maxEnd) {
    // 没设期限 + 停机太久：把睡眠截止在 maxSleepHours，剩下时间按「醒着」算
    const ended = endSleep(base, { now: maxEnd, reason: 'offline-cap', config });
    return {
      state: { ...ended.state, lastSeenAt: now, history: pushHistory(ended.state, { at: now, kind: 'offline', note: note + '，睡眠按上限截断', gapMs }, config.historyLimit ?? 40) },
      changed: true,
      gapMs,
      action: 'capped',
    };
  }
  return {
    state: { ...base, lastSeenAt: now, history: pushHistory(base, { at: now, kind: 'offline', note, gapMs }, config.historyLimit ?? 40) },
    changed: true,
    gapMs,
    action: 'still-asleep',
  };
}
