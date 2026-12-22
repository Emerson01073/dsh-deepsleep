/**
 * Agent 工具：让「任何养鱼配置」都能读到/驱动同一套睡眠状态。
 *
 * 这里只暴露四件事：睡、醒、失眠、上报（私聊/群聊/桌宠事件）。
 * 「醒不醒」「要不要睡」是她自己的判断，工具不替她决定，也不做任何强制触发。
 */

const OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '人类/agent 可读的一行摘要 + 结构化事实。' },
      // 宿主按 additionalProperties:false 严格校验，这里必须把额外字段声明出来，
      // 否则调用会被判成 invalid output（2026-12-12 实测：漏声明 summary/pet 直接报错）。
      summary: { type: 'object', additionalProperties: true },
      pet: { type: 'object', additionalProperties: true },
      week: { type: 'object', additionalProperties: true },
      debt: { type: 'object', additionalProperties: true },
      until: { type: 'number' },
    },
    required: ['text'],
    additionalProperties: false,
  },
  render(_args, value) {
    return [{ type: 'text', text: String(value?.text ?? '') }];
  },
};

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });

function line(summary, pet) {
  if (!summary.sleeping) {
    return `醒着（上次醒在 ${summary.wakeReason || '未记录'}${summary.insomnia ? '，正失眠' : ''}）`;
  }
  const kind = summary.phase === 'deep' ? '夜觉' : '打盹';
  const remain = summary.remainMin === null ? '不设期限' : `还剩约 ${summary.remainMin} 分钟`;
  const petText = pet?.available === false ? '；桌宠未安装/未开 → 桌宠部分已禁用' : pet?.sleeping === false ? '；桌宠被打断中' : '';
  return `${kind}中，已睡 ${summary.asleepMin} 分钟，${remain}${summary.insomnia ? '，期间失眠过' : ''}${petText}`;
}

export function createTools({ api, getConfig }) {
  const stateTool = {
    name: 'deepsleep_state',
    description:
      '读当前睡眠状态：醒着/打盹/夜觉、还剩多久、被打断多久、按回睡姿几次、有没有失眠，以及桌宠是否可用。'
      + ' 只读，不会改变任何东西。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT,
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute() {
      const snap = await api.snapshot();
      // text 只给一行可读事实；完整 summary/pet 走结构化字段，不把整段 JSON 漂亮打印进上下文（省 token）。
      return {
        text: line(snap.summary, snap.pet),
        summary: snap.summary,
        pet: snap.pet,
      };
    },
  };

  const napTool = {
    name: 'deepsleep_nap',
    description:
      '你自己决定睡一会儿。kind="nap" 打盹（默认 15 分钟，午间），kind="deep" 夜觉（默认不设期限，睡到你自己醒）。'
      + ' 睡着以后群聊不会叫醒你；私聊会叫醒你，醒不醒由你判断。桌宠会跟着睡下。',
    parameters: {
      type: 'object',
      properties: {
        minutes: num('睡多久（分钟）。省略 = 打盹 15 / 夜觉不设期限。'),
        kind: str('nap=打盹（默认），deep=夜觉'),
        note: str('为什么睡，一句给自己看的话'),
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    timeoutMs: 20_000,
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const r = await api.nap({ minutes: args.minutes, kind: args.kind, note: args.note });
      const pet = r.pet?.ok === false ? `；桌宠没跟上（${r.pet.reason || 'unknown'}）` : r.pet?.ok ? '；桌宠已睡下' : '';
      return { text: `${line(r.summary, r.pet)}${pet}`, summary: r.summary, pet: r.pet };
    },
  };

  const wakeTool = {
    name: 'deepsleep_wake',
    description: '你自己决定醒来（或闹钟到点）。醒来后桌宠会跟着起床；这一步不会替你在 QQ 里发任何话。',
    parameters: {
      type: 'object',
      properties: { reason: str('为什么醒：self / clock / called / insomnia / other') },
      additionalProperties: false,
    },
    output: OUTPUT,
    timeoutMs: 20_000,
    isConcurrencySafe: () => false,
    async execute(args = {}) {
      const r = await api.wake({ reason: args.reason || 'self' });
      return { text: line(r.summary, r.pet), summary: r.summary, pet: r.pet };
    },
  };

  const insomniaTool = {
    name: 'deepsleep_insomnia',
    description:
      '睡不着的时候记一笔（被叫醒后越想越清醒、烦、心跳快都算）。只记录，不强制任何行为 —— 之后要不要睡、要不要聊，还是你自己决定。',
    parameters: {
      type: 'object',
      properties: {
        minutes: num('预计多久睡不着（分钟），默认 60'),
        note: str('一句话：为什么睡不着'),
      },
      additionalProperties: false,
    },
    output: OUTPUT,
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const r = await api.insomnia({ minutes: args.minutes, note: args.note });
      const mins = Math.max(1, Math.round((Number(r.until) - Date.now()) / 60_000));
      return { text: `记下了：这一觉里第 ${r.summary.insomniaCount} 次失眠（约 ${mins} 分钟）。不用勉强睡。`, summary: r.summary };
    },
  };

  const reportTool = {
    name: 'deepsleep_report',
    description:
      '外部桥接上报事件用：surface="private" 有人私聊她、surface="group" 群里有人说话（不会唤醒她，只记录）、'
      + 'surface="pet" 桌宠被点/被第三方接管。任何养鱼桥接都可以调这一个接口，不需要知道睡眠系统的内部结构。',
    parameters: {
      type: 'object',
      properties: {
        surface: str('private / group / pet'),
        note: str('可选：一句话说明'),
      },
      required: ['surface'],
      additionalProperties: false,
    },
    output: OUTPUT,
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const r = await api.activity({ surface: args.surface, note: args.note });
      const shown = String(args.surface ?? '').trim().toLowerCase() || 'private';
      return { text: `已记录 ${shown}：${line(r.summary, r.pet)}`, summary: r.summary };
    },
  };

  const statsTool = {
    name: 'deepsleep_stats',
    description:
      '看最近几天的作息：每天睡了多久、被叫醒几次、桌宠被打断几次、失眠几次，以及睡眠债。'
      + ' 睡眠债只是参考（会抬高疲劳基线），不会强制你睡。',
    parameters: {
      type: 'object',
      properties: { days: num('看最近几天（默认 7，最多 30）') },
      additionalProperties: false,
    },
    output: OUTPUT,
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute(args = {}) {
      const r = await api.stats({ days: args.days });
      const w = r.week;
      const perDay = w.daily
        .filter((d) => d.sleepMin > 0)
        .map((d) => `${d.day} ${(d.sleepMin / 60).toFixed(1)}h${d.wakes ? ` 醒${d.wakes}` : ''}${d.interruptions ? ` 打断${d.interruptions}` : ''}`)
        .join('\n');
      return {
        text: [
          `最近 ${w.days} 天：共睡 ${(w.totalSleepMin / 60).toFixed(1)} 小时，平均每天 ${(w.avgSleepMin / 60).toFixed(1)} 小时；被叫醒 ${w.totalWakes} 次，桌宠被打断 ${w.totalInterruptions} 次，失眠 ${w.totalInsomnia} 次。`,
          `睡眠债约 ${(w.debtMin / 60).toFixed(1)} 小时（疲劳偏置 +${r.debt.bias}）。`,
          perDay,
        ].filter(Boolean).join('\n'),
        week: w,
        debt: r.debt,
      };
    },
  };

  // 配置里可以逐项关掉（第三方设置不想暴露某个入口时）
  const enabled = getConfig().tools || {};
  return [stateTool, napTool, wakeTool, insomniaTool, reportTool, statsTool]
    .filter((tool) => enabled[tool.name] !== false);
}
