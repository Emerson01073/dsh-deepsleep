/**
 * 桌宠适配层：只做「有没有桌宠」和「让它睡 / 叫它醒 / 它现在睡没睡」三件事。
 *
 * 背景（2026-12-12 实测 dsh-pet 0.4.9）：桌宠插件自带一套睡眠语义 ——
 *   POST /dsh-pet-7340/sleep?pet=<id>  入睡（宿主挑三段动画「开始/循环/起来」写进 pets.<id>.sleep）
 *   POST /dsh-pet-7340/wake?pet=<id>   醒来（只清状态）
 *   睡着时它从「自动来源」里被摘掉，手动动画也会被拒 → 睡眠期间不会有别的动画插进来。
 * 所以这里**不写配置**：PUT /config 会重建白名单并 requestRestart()，把桌宠 Helper 重启一遍，
 * 每打一次盹都重启一次显然不对（这条写进 README 的风险提示里）。
 *
 * 没装桌宠（或桌宠没开）时：`available:false`，插件的桌宠部分整体禁用，其他部分照常工作。
 */

const PET_BASE_PATH = '/dsh-pet-7340';
const TIMEOUT_MS = 3000;

/** 接口前缀可按配置覆盖（桌宠换了挂载点时不改代码）；空/非法值回退默认 PET_BASE_PATH。 */
function petRoot(basePath) {
  const raw = String(basePath || '').trim().replace(/^\/+|\/+$/g, '');
  return raw ? `/${raw}` : PET_BASE_PATH;
}

async function jsonFetch(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

/** 探测桌宠：能读到 main 宠物条目才算装了且开着。 */
export async function detectPet(origin, petId = 'main', basePath = PET_BASE_PATH) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  if (!base) return { available: false, reason: 'no-origin', petId };
  try {
    const { ok, body } = await jsonFetch(`${base}${petRoot(basePath)}/config`);
    if (!ok || !body?.main) return { available: false, reason: 'no-config', petId };
    const pets = Array.isArray(body.main.pets) ? body.main.pets : [];
    if (!pets.some((p) => String(p?.id ?? '') === petId)) {
      return { available: false, reason: 'no-such-pet', petId, known: pets.map((p) => p?.id) };
    }
    const sets = body.main?.animations?.sleep;
    // 成功时也要带 reason：外层是 Object.assign 合并，不留空的话上一次的失败原因会一直挂在那里
    // （实测就把「不可用（no-config）」和 available:true 同时显示出来了）。
    return { available: true, reason: '', petId, hasSleepSets: Array.isArray(sets) && sets.length > 0 };
  } catch (error) {
    return { available: false, reason: 'unreachable', petId, error: String(error?.message ?? error).slice(0, 160) };
  }
}

export async function petSleep(origin, petId = 'main', basePath = PET_BASE_PATH) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  try {
    const { ok, status, body } = await jsonFetch(`${base}${petRoot(basePath)}/sleep?pet=${encodeURIComponent(petId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!ok || body?.ok === false) {
      return { ok: false, reason: body?.code || body?.reason || `http-${status}`, message: body?.error || body?.message || '' };
    }
    return { ok: true, sleeping: body?.sleeping !== false, changed: body?.changed === true, start: body?.start || '', loop: body?.loop || '' };
  } catch (error) {
    return { ok: false, reason: 'unreachable', message: String(error?.message ?? error).slice(0, 160) };
  }
}

export async function petWake(origin, petId = 'main', basePath = PET_BASE_PATH) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  try {
    const { ok, status, body } = await jsonFetch(`${base}${petRoot(basePath)}/wake?pet=${encodeURIComponent(petId)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    if (!ok || body?.ok === false) {
      return { ok: false, reason: body?.code || body?.reason || `http-${status}`, message: body?.error || body?.message || '' };
    }
    return { ok: true, sleeping: false, changed: body?.changed === true };
  } catch (error) {
    return { ok: false, reason: 'unreachable', message: String(error?.message ?? error).slice(0, 160) };
  }
}

/**
 * 它此刻睡没睡（读不到就返回 null：不要拿猜的当真）。
 *
 * 位置很关键：dsh-pet 0.4.9 的睡姿是**每只宠物**自己的叶子 `pets.<id>.sleep.data`，
 * 全局 `sections` 里根本没有 `sleep`（只有 balance/workStatus/notify/config/menu/focusSession/env）。
 * 之前读 sections.sleep 永远拿 null，于是「桌宠被点醒了」这件事一次都发现不了。
 * data 为 null = 这个宿主周期里还没睡过（宿主重启会把睡姿清空，见 dsh-pet 的 SleepStore）。
 */
export async function petSleeping(origin, petId = 'main', basePath = PET_BASE_PATH) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  try {
    const { ok, body } = await jsonFetch(`${base}${petRoot(basePath)}/state?pet=${encodeURIComponent(petId)}`);
    if (!ok || !body) return null;
    const leaf = body?.pets?.[petId]?.sleep;
    if (leaf) {
      const data = leaf.data;
      if (data && typeof data.sleeping === 'boolean') return data.sleeping;
      if (data === null) return false; // 没睡过 = 没在睡
    }
    // 旧版本兜底：曾经把 sleep 放在全局 sections 里。
    const legacy = body?.sections?.sleep?.data;
    if (legacy && typeof legacy.sleeping === 'boolean') return legacy.sleeping;
    return null;
  } catch {
    return null;
  }
}

export { PET_BASE_PATH, petRoot };

/**
 * 等睡姿变化（长轮询，不是轮询）。
 *
 * dsh-pet 的 `GET /state?since=&timeout=` 在「版本没变」时**挂住不返回**，任意叶子被写过就立刻应答
 * （见 routes/state.ts 的长轮询分支）。所以点醒事件能在一瞬间拿到，不用 3 秒一拍地猜：
 * 延迟从 0~3s 降到「写叶子那一下」，请求数也从每 3 秒一次降到「每次变化一次」。
 *
 * @returns `{counter, sleeping}`；超时/断线/形状不对返回 null（调用方下一拍重挂，别拿猜的当真）。
 */
export async function petSleepWatch(origin, petId = 'main', since = 0, timeoutMs = 12_000, basePath = PET_BASE_PATH) {
  const base = String(origin ?? '').replace(/\/+$/, '');
  if (!base) return null;
  const query = `pet=${encodeURIComponent(petId)}&since=${encodeURIComponent(String(since))}&timeout=${encodeURIComponent(String(timeoutMs))}`;
  try {
    const res = await fetch(`${base}${petRoot(basePath)}/state?${query}`, {
      signal: AbortSignal.timeout(timeoutMs + 3_000), // 比服务端超时宽一点，别在自家这侧先断
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    if (!body || typeof body.counter !== 'number') return null;
    const data = body?.pets?.[petId]?.sleep?.data;
    const sleeping = data && typeof data.sleeping === 'boolean' ? data.sleeping : data === null ? false : null;
    return { counter: body.counter, sleeping };
  } catch {
    return null;
  }
}
