/**
 * feiyu-life 适配读取层 —— 独立于 deepsleep 核心状态机，可单独摘除。
 *
 * 职责：读独立包 `dsh-feiyu-deepsleep-adapter` 写出的 vitality 契约文件，
 * 交给 deepsleep 快照。核心不直接依赖 feiyu-life 的内部文件名与字段结构：
 * 摘了独立包，契约文件缺失，这里回退 `available:false`，deepsleep 自己按近 3 天缺觉推算。
 *
 * 边界：只同步「精力/睡眠债」这类参考值；睡/醒相位仍以 deepsleep 自己的
 * 状态机为唯一真相，不被 feiyu-life 反推覆盖（避免两套睡/醒双写）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 独立包写出的契约文件名（放在 deepsleep 自己的目录下）。 */
export const VITALITY_CONTRACT_FILE = 'feiyu-vitality.json';
/** 本插件认识的契约格式版本；旧契约没有 schemaVersion 字段时按 v1 处理（向后兼容）。 */
export const VITALITY_CONTRACT_VERSION = 1;

const clampNum = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};

/** 解析 DSH 主目录（与 deepsleep 自己的 home 口径一致）。 */
export function resolveHome(env = process.env, homeDir = '') {
  const fromEnv = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : '';
  return fromEnv || join(homeDir || '', '.dsh');
}

function contractPath(home) {
  return join(home, 'deepsleep', VITALITY_CONTRACT_FILE);
}

/** 是否存在独立包写出的 vitality 契约文件。 */
export function detectFeiyuLife({ home, fs = { existsSync } } = {}) {
  if (!home) return false;
  return fs.existsSync(contractPath(home));
}

/**
 * 读取独立包发布的 feiyu-life vitality 契约。
 *
 * @param {object} opts
 * @param {string} opts.home            DSH 主目录
 * @param {number} [opts.now]           当前时间戳（测试注入）
 * @param {number} [opts.staleMs]       契约超过这段时间没更新就视为陈旧，不回灌
 * @param {object} [opts.fs]            文件系统桩（测试注入）
 * @returns {{available:boolean, source?:string, energy?:number, sleepDebtMinutes?:number,
 *   stress?:number, socialNeed?:number, readAt?:number, updatedAt?:number, reason?:string}}
 */
export function readFeiyuVitality({ home, now = Date.now(), staleMs = 6 * 3600_000, fs = { existsSync, readFileSync } } = {}) {
  const missing = (reason) => ({ available: false, reason });
  if (!home) return missing('no-home');

  const file = contractPath(home);
  if (!fs.existsSync(file)) return missing('no-contract');

  let contract;
  try {
    contract = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return missing('unreadable');
  }
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return missing('bad-contract');
  // 契约格式版本：缺省按 v1（旧版适配包），写了别的版本就当不认识 —— 回退本地推算，别拿错口径当真
  if (contract.schemaVersion !== undefined && Number(contract.schemaVersion) !== VITALITY_CONTRACT_VERSION) {
    return missing('unsupported-version');
  }

  const energy = clampNum(contract.energy, 0, 100, NaN);
  if (Number.isNaN(energy)) return missing('bad-energy');
  const sleepDebtMinutes = clampNum(contract.sleepDebtMinutes, 0, 1440, 0);
  const stress = clampNum(contract.stress, 0, 100, 0);
  const socialNeed = clampNum(contract.socialNeed, 0, 100, 0);

  const updatedAt = Number(contract.updatedAt) || 0;
  // 陈旧数据不回灌：拿旧精力值覆盖本地推算，比没有更糟。
  if (updatedAt > 0 && now - updatedAt > Number(staleMs)) return missing('stale');

  return {
    available: true,
    source: String(contract.source || 'feiyu-life'),
    energy,
    sleepDebtMinutes,
    stress,
    socialNeed,
    readAt: now,
    updatedAt,
  };
}
