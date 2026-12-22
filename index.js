/**
 * dsh-deepsleep — 睡觉是睡觉，桌宠跟着睡，醒不醒她自己定。
 *
 * 谁用得上：任何「有一个一直在线的 agent + 可选一只桌宠」的配置（俗称养鱼配置）。
 * 它不依赖某个桥接的内部结构，只认三种事件：有人私聊她 / 群里有人说话 / 桌宠被点。
 *
 * 三条硬规则（用户 2026-12-12 定的）：
 *   1. 睡/醒由她自己决定，插件不做任何强制触发；
 *   2. 群聊不唤醒她，私聊叫得醒她 —— 醒不醒仍然是她的判断；
 *   3. 桌宠被点醒后，如果 putBackMs（默认 2 分钟）内没人私聊她，桌宠回到睡姿；她自己的睡眠状态不变。
 *
 * 桌宠部分是可选的：没装 dsh-pet（或它没开）时整体禁用，其余功能照常。
 */

import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { detectPet, petSleep, petSleepWatch, petWake } from './lib/pet.js';
import { createServer } from './lib/server.js';
import { sleepDebtBias, weekStats } from './lib/stats.js';
import { createTools } from './lib/tools.js';
import {
  DEFAULTS,
  createSleepState,
  drowsiness,
  endSleep,
  markInsomnia,
  noteActivity,
  notePutBack,
  pickNaturalMinutes,
  reconcileOffline,
  startSleep,
  summarize,
  tickAction,
  wakeBias,
} from './lib/state.js';
import { windowAction } from './lib/window.js';
import { readFeiyuVitality, resolveHome } from './lib/feiyuLifeAdapter.js';

export const name = 'dsh-deepsleep';

/** tools 是真需要的；webServer 用 ctx.get 软取，装在没有 web 面的宿主上也能加载。 */
export const inject = ['tools'];

const CONFIG_DEFAULTS = {
  napMinutes: 15,
  deepMinutes: 0,
  /** 睡眠目标（小时）：睡眠债 / 作息统计按它算 */
  targetSleepHours: 7.5,
  /** deepsleep_stats 默认看最近几天 */
  statsDays: 7,
  /**
   * 自然醒（用户 2026-12-12 要求）：夜觉没指定时长时，按 90 分钟睡眠周期挑一个「睡够」的点，
   * 而不是无限睡下去、也不是硬闹钟。目标 8 小时，落在 7~9.5 小时之间，带 ±10 分钟抖动。
   */
  naturalWake: {
    enabled: true,
    targetMinutes: 480,
    minMinutes: 420,
    maxMinutes: 570,
    cycleMinutes: 90,
    jitterMinutes: 10,
  },
  putBackMs: 2 * 60_000,
  tickMs: 5_000,
  /** 醒来后还有几次「被找」带着困意（睡眠惯性）—— 保留兼容，实际次数按级别分级 */
  inertiaTurns: 2,
  /** 惯性剩余次数按级别分级：[level1 迷糊, level2 不耐烦, level3 真烦] */
  inertiaTurnsByLevel: [1, 2, 3],
  /** 离线段折算进睡眠债的抵扣比例（0~1）：离线算待着休息，按一半抵缺觉，不当真实睡眠 */
  offlineRepairRatio: 0.5,
  /** 停机多久算「离线」（正常重启的几秒抖动不算） */
  offlineMinGapMs: 5 * 60_000,
  /** 作息窗口：默认关，只在她自己没决定时兜底 */
  window: {
    enabled: false,
    sleepStart: '23:30',
    sleepEnd: '07:30',
    jitterMinutes: 30,
    graceMinutes: 0,
  },
  /** 空 = 自动生成并持久化；填了就固定用它（第三方桥接要记一个稳定令牌时用） */
  apiToken: '',
  pet: {
    // 2026-12-12 用户要求「睡眠系统和桌宠独立但并行」：桌宠侧已由 dsh-pet-deepsleep 接管
    // （它带右键菜单开关、能单独装/卸）。睡眠中枢自己**默认不再碰桌宠**，这里保留开关只作应急回退：
    // 想退回旧的「睡眠中枢直连桌宠」行为，把它设成 true 即可（两套别同时开）。
    enabled: false,
    petId: 'main',
    /** 旧版「睡眠中枢直连桌宠」的接口前缀；空 = 用 lib/pet.js 的默认值（桌宠换了挂载点时可改） */
    basePath: '',
    /** 拿不到 webServer 时的桌宠地址兜底，例如 http://127.0.0.1:51234 */
    origin: '',
    /** 探测不到桌宠时多久再试一次 */
    recheckMs: 5 * 60_000,
  },
  tools: {},
  /**
   * feiyu-life 适配（2026-12-13）：装了 dsh-feiyu-life 就同步它的 vitality
   * （精力/睡眠债）；没装或读不到，自动回退 deepsleep 自己的推算。相位仍以本插件为准。
   */
  feiyuLife: {
    enabled: true,
    /** feiyu-life 状态超过这段时间没更新就视为陈旧，不回灌（夜里离线时长可能超过 2h，放宽到 6h） */
    staleMs: 6 * 3600_000,
  },
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeConfig(raw) {
  const merged = { ...CONFIG_DEFAULTS, ...(isPlainObject(raw) ? raw : {}) };
  merged.pet = { ...CONFIG_DEFAULTS.pet, ...(isPlainObject(raw?.pet) ? raw.pet : {}) };
  merged.window = { ...CONFIG_DEFAULTS.window, ...(isPlainObject(raw?.window) ? raw.window : {}) };
  merged.naturalWake = { ...CONFIG_DEFAULTS.naturalWake, ...(isPlainObject(raw?.naturalWake) ? raw.naturalWake : {}) };
  merged.window.enabled = merged.window.enabled === true;
  merged.tools = isPlainObject(raw?.tools) ? raw.tools : {};
  merged.feiyuLife = {
    ...CONFIG_DEFAULTS.feiyuLife,
    ...(isPlainObject(raw?.feiyuLife) ? raw.feiyuLife : {}),
  };
  merged.feiyuLife.enabled = merged.feiyuLife.enabled !== false;
  const num = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const num1 = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n * 10) / 10)) : fallback;
  };
  merged.feiyuLife.staleMs = num(merged.feiyuLife.staleMs, 6 * 3600_000, 1_000, 24 * 3600_000);
  merged.naturalWake.enabled = merged.naturalWake.enabled !== false;
  merged.naturalWake.targetMinutes = num(merged.naturalWake.targetMinutes, 480, 60, 24 * 60);
  merged.naturalWake.minMinutes = num(merged.naturalWake.minMinutes, 420, 30, 24 * 60);
  merged.naturalWake.maxMinutes = num(merged.naturalWake.maxMinutes, 570, merged.naturalWake.minMinutes, 24 * 60);
  merged.naturalWake.cycleMinutes = num(merged.naturalWake.cycleMinutes, 90, 20, 180);
  merged.naturalWake.jitterMinutes = num(merged.naturalWake.jitterMinutes, 10, 0, 60);
  merged.napMinutes = num(merged.napMinutes, 15, 5, 180);
  merged.deepMinutes = num(merged.deepMinutes, 0, 0, 24 * 60);
  merged.targetSleepHours = num1(merged.targetSleepHours, 7.5, 1, 16);
  merged.statsDays = num(merged.statsDays, 7, 1, 30);
  merged.putBackMs = num(merged.putBackMs, DEFAULTS.putBackMs, 30_000, 60 * 60_000);
  merged.inertiaTurns = num(merged.inertiaTurns, 2, 0, 5);
  merged.offlineMinGapMs = num(merged.offlineMinGapMs, 5 * 60_000, 60_000, 24 * 3600_000);
  merged.offlineRepairRatio = Math.max(0, Math.min(1, num(merged.offlineRepairRatio, 0.5, 0, 100) / 100));
  const rawTurns = Array.isArray(merged.inertiaTurnsByLevel) ? merged.inertiaTurnsByLevel : [];
  merged.inertiaTurnsByLevel = [1, 2, 3].map((fallback, i) => Math.max(0, num(rawTurns[i], fallback, 0, 5)));
  merged.window.jitterMinutes = num(merged.window.jitterMinutes, 30, 0, 180);
  merged.window.graceMinutes = num(merged.window.graceMinutes, 0, 0, 240);
  merged.tickMs = num(merged.tickMs, 5_000, 1_000, 60_000);
  merged.pet.recheckMs = num(merged.pet.recheckMs, 5 * 60_000, 30_000, 60 * 60_000);
  merged.pet.petId = String(merged.pet.petId || 'main');
  const basePath = String(merged.pet.basePath || '').trim().replace(/^\/+|\/+$/g, '');
  merged.pet.basePath = basePath ? `/${basePath}` : '';
  return merged;
}

function stateFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'deepsleep', 'state.json');
}

/**
 * 事件流水（2026-12-12 加）：一次睡/醒一条，只追加。
 *
 * 为什么不用 state.json 里的 history：那个只有 40 条、还会被整份覆盖，
 * 一晚上加上桌宠打断就没了；出事时（她名义醒着、桥接还在睡）只能翻桥接日志。
 * 这里落一份长的，`node` 一行就能复盘「谁、什么时候、把她弄成什么状态」。
 */
function eventsFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'deepsleep', 'events.jsonl');
}

const EVENTS_MAX_BYTES = 2 * 1024 * 1024;
const EVENTS_KEEP_LINES = 4000;

function appendEvent(entry) {
  const file = eventsFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      if (statSync(file).size > EVENTS_MAX_BYTES) {
        const kept = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-EVENTS_KEEP_LINES);
        writeFileSync(file, `${kept.join('\n')}\n`, 'utf8');
      }
    } catch { /* 文件还不存在：正常，直接追加 */ }
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch { /* 审计写不进去不能拦住睡觉 */ }
}

/** 损坏的 state.json 先改名留档，再按全新状态启动 —— 别让「重启后失忆」无声无踪。 */
function backupCorruptState(file, log, reason) {
  try {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
    const backup = `${file}.corrupt-${stamp}.json`;
    renameSync(file, backup);
    log?.(`state.json 损坏（${reason}）→ 已另存 ${backup}，本次按全新状态启动`);
  } catch (error) {
    log?.(`state.json 损坏（${reason}），且备份失败`, error);
  }
}

function loadState(now, log) {
  const file = stateFile();
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') log?.('读取 state.json 失败，按全新状态启动', error);
    return createSleepState(now);
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || !raw.phase) {
      backupCorruptState(file, log, '缺少 phase');
      return createSleepState(now);
    }
    return { ...createSleepState(now), ...raw };
  } catch (error) {
    backupCorruptState(file, log, '不是合法 JSON');
    return createSleepState(now);
  }
}

let lastSaveError = '';
function saveState(state, log) {
  const file = stateFile();
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, file);
    lastSaveError = '';
  } catch (error) {
    // 落盘失败不拦内存里的状态，但必须留痕（同一错误只报一次，避免刷屏）
    const text = String(error?.message || error);
    if (text !== lastSaveError) {
      lastSaveError = text;
      log?.('写入 state.json 失败（内存状态继续，重启后可能回退）', error);
    }
  }
}

function randomToken() {
  // 不引入额外依赖：32 字节十六进制。宿主没 crypto 时用 Math.random 兜底，别产出全 0 令牌。
  const bytes = new Uint8Array(32);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function apply(ctx, rawConfig) {
  let config = normalizeConfig(rawConfig);
  const started = Date.now();
  // 日志函数要在 loadState 之前存在：state.json 损坏/读失败时要靠它留痕
  const log = (message, error = null) => {
    const text = error ? `${message} ${String(error?.message || error)}` : message;
    try {
      const logger = ctx?.logger;
      if (typeof logger?.warn === 'function') logger.warn(`[dsh-deepsleep] ${text}`);
      else if (typeof logger?.info === 'function') logger.info(`[dsh-deepsleep] ${text}`);
    } catch { /* 记日志不能把插件弄挂 */ }
  };

  // 离线补算：停机不能当成「她在睡」（2026-12-12）。先按真实时间把状态推到现在。
  const bootAt = Date.now();
  const boot = reconcileOffline(loadState(bootAt, log), { now: bootAt, config });
  let state = boot.state;

  // 自然醒补算（2026-12-12）：她本来就睡着、又是「不设期限」的旧状态（until=0），
  // 按 since 补一个自然醒时刻。已经睡过这个点就当场该醒（下一拍 expire），不会无限睡下去。
  if (state.phase !== 'awake' && state.kind === 'deep' && state.naturalWake !== true && !state.until && config.naturalWake.enabled) {
    const naturalMinutes = pickNaturalMinutes(config);
    state = { ...state, naturalWake: true, until: Number(state.since) + naturalMinutes * 60_000, updatedAt: bootAt };
    saveState(state, log);
    log(`补上自然醒：睡够 ${naturalMinutes} 分钟就醒（到 ${new Date(state.until).toLocaleString('sv-SE')}）`);
  }

  // 开机补算的结论也记一条：停机那段时间按什么算的，事后只有这行说得清。
  if (boot.changed && boot.action && boot.action !== 'none' && boot.action !== 'first-seen') {
    appendEvent({
      at: bootAt,
      source: 'offline',
      action: boot.action,
      phase: state.phase,
      until: Number(state.until) || 0,
      wakeReason: String(state.wakeReason || ''),
      gapMin: Math.round((Number(boot.gapMs) || 0) / 60_000),
      note: '开机补算',
    });
  }

  /* ------------------------------------------------------- 令牌（落盘，桥接要稳定） */
  let token = String(config.apiToken || '');
  if (!token) {
    const file = join(dirname(stateFile()), 'token');
    try {
      token = readFileSync(file, 'utf8').trim();
      if (!token) throw new Error('empty');
      // 令牌是本地密钥：尽量收紧成仅当前用户可读写（Windows 上 chmod 基本是 no-op，失败不报错）
      try { chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      token = randomToken();
      try {
        mkdirSync(dirname(stateFile()), { recursive: true });
        writeFileSync(file, token, { encoding: 'utf8', mode: 0o600 });
        try { chmodSync(file, 0o600); } catch { /* ignore */ }
      } catch { /* 写不了就只在内存里用 */ }
    }
  }

  /* ------------------------------------------------------------------ 桌宠可用性 */
  const pet = { available: null, checkedAt: 0, reason: '', sleeping: null };
  // 桌宠这一侧是否已经「推过睡姿」（宿主重启会清空桌宠的睡眠态，所以启动后要补推一次）
  let petSleepPushed = false;
  // 探测失败后的连续次数：桌宠 Helper 比宿主晚起来 1~2 秒，等 5 分钟才重试太钝了
  let petFailStreak = 0;
  // 长轮询水位（/state 的 counter）与在飞标记：一次只挂一个等待，超时了下一拍再挂
  let petWatchCursor = 0;
  let petWatchBusy = false;
  const origin = () => {
    const ws = ctx?.get?.('webServer');
    try {
      const fromWs = ws?.getOrigin?.() || (ws?.port ? `http://127.0.0.1:${ws.port}` : '');
      if (fromWs) return fromWs;
    } catch { /* fallthrough */ }
    // 兜底：宿主内核比插件晚起来时 webServer 还不在，允许配置里写死桌宠地址。
    return String(config.pet.origin || '').replace(/\/+$/, '');
  };

  async function ensurePet(force = false) {
    if (config.pet.enabled === false) return { available: false, reason: 'disabled-in-config' };
    const now = Date.now();
    // 失败时用退避重试（2s→4s→…→recheckMs），成功时才用满 recheckMs。
    const ttl = pet.available === true
      ? config.pet.recheckMs
      : Math.min(config.pet.recheckMs, 2000 * 2 ** Math.min(4, petFailStreak));
    if (!force && pet.checkedAt && now - pet.checkedAt < ttl) return pet;
    const found = await detectPet(origin(), config.pet.petId, config.pet.basePath);
    Object.assign(pet, found, { checkedAt: now });
    if (found.available) {
      petFailStreak = 0;
    } else {
      petFailStreak += 1;
      if (petFailStreak === 1 || petFailStreak % 10 === 0) {
        log(`桌宠不可用（${found.reason}）→ 桌宠部分已禁用，其余功能照常`);
      }
    }
    return pet;
  }

  async function pushPet(action) {
    const p = await ensurePet();
    if (!p.available) return { ok: false, reason: p.reason || 'unavailable', skipped: true };
    const result = action === 'sleep'
      ? await petSleep(origin(), config.pet.petId, config.pet.basePath)
      : await petWake(origin(), config.pet.petId, config.pet.basePath);
    if (!result.ok) log(`桌宠 ${action} 失败：${result.reason || result.message || 'unknown'}`);
    else {
      petSleepPushed = action === 'sleep';
      petWatchCursor = 0; // 版本已变，下一拍立刻取一份新状态，不用等长轮询超时
    }
    return result;
  }

  /* -------------------------------------------------------------------- 状态写入 */
  /**
   * 唯一的状态写入口：落盘 + 只在「睡/醒或期限变了」时记一条事件流水。
   * 所有改动都必须走这里 —— 直接改 `state` 再 saveState 会漏掉流水（12:53 那次就查不出来源）。
   */
  const persist = (next, { source = '', note = '' } = {}) => {
    const prev = state;
    state = next;
    saveState(state, log);
    const phaseChanged = String(prev?.phase || '') !== String(state?.phase || '');
    const untilChanged = (Number(prev?.until) || 0) !== (Number(state?.until) || 0);
    if (phaseChanged || untilChanged) {
      appendEvent({
        at: Date.now(),
        source: String(source || ''),
        phase: state.phase,
        prevPhase: prev?.phase || '',
        kind: state.kind || '',
        until: Number(state.until) || 0,
        naturalWake: state.naturalWake === true,
        // 期限是不是她定的：事后复盘「这一觉该不该被外人改写」就靠这一位
        ownAlarm: state.phase !== 'awake' && Number(state.until) > 0
          && state.naturalWake !== true && state.auto !== true,
        auto: state.auto === true,
        wakeReason: String(state.wakeReason || ''),
        note: String(note || '').slice(0, 200),
      });
    }
    return state;
  };
  const commit = (next, extra = {}) => {
    persist(next, { source: extra.source, note: extra.note });
    return { state, ...extra };
  };

  const snapshot = async ({ detail = false } = {}) => {
    const p = await ensurePet();
    const now = Date.now();
    const summary = summarize(state, now);
    const base = {
      summary,
      pet: { available: p.available === true, reason: p.reason || '', petId: config.pet.petId, sleeping: pet.sleeping },
    };
    // 瘦身（省 token / 减体积）：默认只回 summary + pet；week/debt/bias/energy 这些低频数据
    // 只有显式 ?detail=1 或走 /stats 时才算、才回。
    if (!detail) return base;
    const debt = sleepDebtBias(state.history, { now, targetHours: config.targetSleepHours, offlineRepairRatio: config.offlineRepairRatio });
    // feiyu-life 适配（独立模块）：装了 dsh-feiyu-life 就同步它的 vitality；
    // 没装 / 读不到 / 数据陈旧 → 自动回退 deepsleep 本地推算。相位仍以本插件为准。
    let external = null;
    if (config.feiyuLife.enabled) {
      external = readFeiyuVitality({
        home: resolveHome(process.env, homedir()),
        now,
        staleMs: config.feiyuLife.staleMs,
      });
    }
    const fromFeiyu = external?.available === true;
    const localEnergy = Math.max(0, Math.min(100, 100 - (debt.bias || 0) * 3));
    return {
      ...base,
      // 起床气梯度：只给事实（睡多久/被打断几次/是否失眠），语气仍由人格卡决定
      bias: wakeBias(state, now),
      week: weekStats(state.history, { now, days: config.statsDays, offlineRepairRatio: config.offlineRepairRatio }),
      debt: fromFeiyu
        ? { ...debt, source: 'feiyu-life', sleepDebtMinutes: external.sleepDebtMinutes }
        : debt,
      // 精力（0~100）：feiyu-life 在跑就用它的精力值，否则由最近 3 天睡眠债推；不参与任何强制判定。
      energy: fromFeiyu ? external.energy : localEnergy,
      // 困意坡度（0~100）：清醒时长 + 睡眠债 + 精力；空闲只作必要条件，桥接据此判断是否允许自动小睡。
      drowsiness: drowsiness({
        awakeMs: (Number(summary.awakeMin) || 0) * 60_000,
        sleepDebtMin: Number(debt.debtMin) || 0,
        energy: fromFeiyu ? external.energy : localEnergy,
      }),
      vitalitySource: fromFeiyu ? 'feiyu-life' : 'local',
      vitality: fromFeiyu
        ? { stress: external.stress, socialNeed: external.socialNeed, sleepDebtMinutes: external.sleepDebtMinutes }
        : null,
      config: { napMinutes: config.napMinutes, deepMinutes: config.deepMinutes, putBackMs: config.putBackMs },
      startedAt: started,
    };
  };

  /**
   * 读当前精力值（0~100）。优先 feiyu-life 契约，读不到/陈旧回退本地睡眠债推算；
   * 都拿不到返回 null，startSleep 会回退固定基准时长。
   */
  const currentEnergy = () => {
    const now = Date.now();
    if (config.feiyuLife.enabled) {
      const ext = readFeiyuVitality({ home: resolveHome(process.env, homedir()), now, staleMs: config.feiyuLife.staleMs });
      if (ext.available && Number.isFinite(Number(ext.energy))) return Number(ext.energy);
    }
    const debt = sleepDebtBias(state.history, { now, targetHours: config.targetSleepHours, offlineRepairRatio: config.offlineRepairRatio });
    const local = Math.max(0, Math.min(100, 100 - (debt.bias || 0) * 3));
    return local;
  };

  /* ------------------------------------------------------------------- 动作入口 */
  const SURFACES = new Set(['private', 'group', 'pet', 'bili']);
  const badRequest = (message) => {
    const error = new Error(message);
    error.statusCode = 400;
    return error;
  };
  const checkMinutes = (value, label) => {
    if (value === undefined || value === null) return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw badRequest(`${label} 必须是正数（分钟）`);
    return n;
  };
  const api = {
    snapshot,
    async nap({ minutes, kind, note } = {}) {
      const now = Date.now();
      // 输入校验：缺省沿用默认（nap / 按精力推算），但写错的值直接报错，别静默归一
      let sleepKind = 'nap';
      if (kind !== undefined && kind !== null && String(kind).trim() !== '') {
        const k = String(kind).trim().toLowerCase();
        if (k !== 'nap' && k !== 'deep') throw badRequest(`kind 非法：${String(kind).slice(0, 20)}（可选 nap | deep）`);
        sleepKind = k;
      }
      const mins = checkMinutes(minutes, 'minutes');
      // 未指定时长的打盹：把当前精力传给状态机，由它按精力推算盹长（低精力长盹、高精力短盹）。
      const energy = currentEnergy();
      const r = startSleep(state, { now, minutes: mins, energy, kind: sleepKind, note, config });
      if (r.changed) commit({ ...r.state, auto: false }, { source: 'nap', note }); // 她自己决定的，窗口别再接管
      const petResult = r.changed ? await pushPet('sleep') : { ok: false, skipped: true };
      log(`她决定${r.state.phase === 'deep' ? '睡下（夜觉）' : '打盹'}${r.until ? `，${mins ?? Math.round((r.until - now) / 60_000)} 分钟后醒` : '，不设期限'}${note ? `：${note}` : ''}`);
      return { summary: summarize(r.state, Date.now()), pet: petResult, until: r.until };
    },
    async wake({ reason } = {}) {
      const r = endSleep(state, { now: Date.now(), reason: reason || 'self', config });
      commit({ ...r.state, auto: false }, { source: 'wake', note: reason || 'self' });
      const petResult = await pushPet('wake');
      log(`她醒了（${r.state.wakeReason}）`);
      return { summary: summarize(r.state, Date.now()), pet: petResult };
    },
    async activity({ surface, note } = {}) {
      // 旧桥接可能不带 surface：沿用 private；但写错的 surface 直接报错，别静默当成「有人私聊」
      const rawSurface = surface === undefined || surface === null ? '' : String(surface).trim().toLowerCase();
      const normalized = rawSurface === '' ? 'private' : rawSurface;
      if (!SURFACES.has(normalized)) {
        throw badRequest(`surface 非法：${String(surface).slice(0, 40)}（可选 private | group | pet | bili）`);
      }
      const r = noteActivity(state, { now: Date.now(), surface: normalized, config });
      if (normalized === 'group') {
        // 群活动只记一个时间戳，不落盘：睡着时群里每说一句就重写 state.json 没必要，
        // 丢了也只是少一条记录；下一次真正的状态变更会一并写盘。
        state = r.state;
      } else {
        commit(r.state, { source: 'activity', note: normalized });
      }
      if (normalized === 'pet') log(`桌宠被打断（${note || '被点/被接管'}）→ ${Math.round(config.putBackMs / 60_000)} 分钟内没人私聊她就按回睡姿`);
      return { summary: summarize(r.state, Date.now()) };
    },
    async stats({ days } = {}) {
      const now = Date.now();
      const span = Math.min(30, Math.max(1, Number(days) || config.statsDays));
      return {
        week: weekStats(state.history, { now, days: span, offlineRepairRatio: config.offlineRepairRatio }),
        debt: sleepDebtBias(state.history, { now, targetHours: config.targetSleepHours, offlineRepairRatio: config.offlineRepairRatio }),
      };
    },
    async insomnia({ minutes, note } = {}) {
      const mins = checkMinutes(minutes, 'minutes');
      const r = markInsomnia(state, { now: Date.now(), minutes: mins, config });
      if (r.changed) commit(r.state);
      log(`她睡不着（第 ${r.state.insomniaCount} 次）${note ? `：${note}` : ''}`);
      return { summary: summarize(r.state, Date.now()), until: r.until };
    },
  };

  /* ---------------------------------------------------------------------- 时序 */
  async function tick() {
    const now = Date.now();
    // 作息窗口兜底（默认关）：只接管「她自己没决定」的状态。
    const win = windowAction(state, { now, config });
    if (win?.kind === 'start-sleep') {
      const r = startSleep(state, { now, minutes: win.minutes, kind: win.sleepKind || 'nap', note: win.note, config });
      persist({ ...r.state, auto: true }, { source: 'window', note: win.note });
      await pushPet('sleep');
      log(`[窗口] 到作息窗口了：${win.sleepKind === 'deep' ? '夜觉' : '打盹'} ${win.minutes} 分钟（她自己决定时会接管）`);
      return;
    }
    if (win?.kind === 'end-sleep') {
      const r = endSleep(state, { now, reason: win.reason, config });
      persist({ ...r.state, auto: false }, { source: 'window', note: win.note });
      await pushPet('wake');
      log(`[窗口] ${win.note}：叫醒（惯性 ${r.state.inertia?.remaining ?? 0} 次）`);
      return;
    }
    const action = tickAction(state, { now, config });
    if (action?.kind === 'expire') {
      const natural = state.naturalWake === true;
      const r = endSleep(state, { now, reason: natural ? 'natural' : 'clock', config });
      commit(r.state, { source: 'expire', note: natural ? '自然醒' : '到点' });
      await pushPet('wake');
      // 自然醒没有起床气（endSleep 里已经跳过惯性），日志也分开写，方便回头数
      log(natural
        ? '自然醒：睡够了，自己起来（要不要再睡由她自己决定）'
        : '睡眠到期，自动醒来（要不要继续睡由她自己决定）');
      return;
    }
    if (action?.kind === 'put-back') {
      commit(notePutBack(state, { now, config }).state, { source: 'put-back' });
      const r = await pushPet('sleep');
      log(`桌宠被打断超过 ${Math.round(config.putBackMs / 60_000)} 分钟且没人找她 → 按回睡姿${r.ok ? '' : `（失败：${r.reason || 'unknown'}）`}`);
      return;
    }
    // 睡着时低频看一眼桌宠：它自己醒了（被点/被捕获）→ 记一笔打断
    if (state.phase !== 'awake' && config.pet.enabled !== false) {
      const p = await ensurePet();
      if (!p.available) return; // 读不到桌宠就不猜，免得把「没接上」记成「被打断」
      // 补推：她本来就睡着（比如宿主刚重启，桌宠的睡眠态是内存里的、重启即空），先把睡姿推过去。
      // 不补这一步，桌宠会一直醒着碎碎念，看着就像没接上。
      if (!petSleepPushed) {
        const r = await pushPet('sleep');
        if (r.ok) pet.sleeping = true;
        else log(`补推睡姿没成功：${r.reason || r.message || 'unknown'}（下一拍再试）`);
        return;
      }
      // 长轮询：叶子一变就回来，点醒事件基本是即时的（原来是 3 秒一拍，看起来「慢半拍」）。
      // 不需要再按 3 秒节流：一次只挂一个等待（petWatchBusy），请求本身就在等变化。
      if (!petWatchBusy) {
        petWatchBusy = true;
        void petSleepWatch(origin(), config.pet.petId, petWatchCursor, Math.max(4_000, config.tickMs + 5_000), config.pet.basePath)
          .then((res) => {
            if (!res) return; // 超时/断线：下一拍重挂，不当成「醒了」
            petWatchCursor = res.counter;
            pet.sleeping = res.sleeping;
            if (res.sleeping === false && state.phase !== 'awake' && !state.petInterruptedAt) {
              commit(noteActivity(state, { now: Date.now(), surface: 'pet', config }).state, { source: 'pet' });
              log('桌宠没在睡姿（被点起或被第三方接管）→ 开始计时');
            }
          })
          .finally(() => {
            petWatchBusy = false;
          });
      }
    }
  }

  // tick 是异步的（探测桌宠最长 3s、推送 3s），tickMs 只有 5s —— 防重入 + 兜住异常，别让 unhandledRejection 带走宿主
  let tickBusy = false;
  const safeTick = () => {
    if (tickBusy) return;
    tickBusy = true;
    void tick()
      .catch((error) => log('tick 出错', error))
      .finally(() => { tickBusy = false; });
  };
  const timer = setInterval(safeTick, config.tickMs);
  timer.unref?.();

  /* ---------------------------------------------------------------------- 接线 */
  const disposers = [() => clearInterval(timer)];

  try {
    const tools = createTools({ api, getConfig: () => config });
    for (const tool of tools) {
      const dispose = ctx.tools.register(tool);
      if (typeof dispose === 'function') disposers.push(dispose);
    }
    log(`注册了 ${tools.length} 个工具（${tools.map((tool) => tool.name).join(' / ')}）`);
  } catch (error) {
    log('工具注册失败', error);
  }

  let server = null;
  // 宿主内核（webServer）可能比插件晚就绪；热重载时旧实例的 prefix 路由也可能还没释放
  // （实测「duplicate prefix route」后新实例就永久没 HTTP 面了）。所以放宽到 60 秒、1 秒一拍；
  // 还拿不到就只保留工具面，别把插件搞挂。
  const tryServer = (attempt = 0) => {
    if (server) return;
    try {
      server = createServer({
        ctx,
        token: () => token,
        snapshot,
        stats: api.stats,
        nap: api.nap,
        wake: api.wake,
        activity: api.activity,
        insomnia: api.insomnia,
        log,
      });
      if (server) {
        disposers.push(server.dispose);
        log(`状态页 ${server.url.replace(/token=[^&]+/, 'token=***')}`);
        log(`桥接上报用 POST ${new URL(server.url).origin}${'/host-deepsleep/api/activity'}（头 x-deepsleep-token；POST 不接受 URL 里的 token）`);
        void ensurePet(true);
        return;
      }
    } catch (error) {
      log('HTTP 面注册失败', error);
      return;
    }
    if (attempt < 60) {
      const t = setTimeout(() => tryServer(attempt + 1), 1_000);
      t.unref?.();
      return;
    }
    log('宿主没有 webServer：HTTP 面上报不可用，只用工具驱动');
  };
  tryServer();

  void ensurePet(true);
  log(`睡眠中枢已就绪（${state.phase === 'awake' ? '醒着' : state.phase === 'deep' ? '夜觉中' : '打盹中'}）`);

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* best effort */ }
    }
  };
}
