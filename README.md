# dsh-deepsleep

独立的**睡眠中枢**：给「有一个一直在线的 agent + 可选一只桌宠」的配置用。
她打盹 / 夜觉，桌宠跟着睡；私聊叫得醒她，醒不醒她定；群聊永远不叫醒。
不依赖任何桥接的内部结构 —— 任何桥接（甚至一个 shell 脚本）只要会 POST 三种事件就能接进来。

> 当前版本：**0.2.0**（发布就绪版）。变更见 [CHANGELOG.md](./CHANGELOG.md)。

## 它做什么

| 规则 | 行为 |
|---|---|
| 睡不睡、打不打盹 | **她自己决定**。插件不做任何强制触发，也没有定时叫睡（作息窗口 `window` 默认关，只是可选兜底）。 |
| 睡着时群聊 | 不唤醒，只记一笔时间。消息该留着留着。 |
| 睡着时私聊 | 叫得醒她；**醒不醒是她的判断**（继续睡 / 聊 / 被吵得睡不着）。 |
| 桌宠同步 | 她睡 → 桌宠睡下；她醒 → 桌宠起床。默认由可选的 dsh-pet-deepsleep 插件负责，本插件不再直连桌宠（`pet.enabled=false`）。 |
| 桌宠被点醒 | 记一次「打断」。`putBackMs`（默认 2 分钟）内没人私聊她 → 桌宠按回睡姿，**她仍在睡**；她要是跟人聊起来了 → 不再按回去。 |
| 失眠 | 记次数和期限，不强制任何行为；桥接可据此调情绪 / 疲劳。 |
| 自然醒 | 夜觉不指定时长时，按 90 分钟周期挑一个「睡够」的点（目标 8h，落在 7–9.5h），不再无限睡。 |
| 睡眠债 / 起床气 | 按近 3 天缺觉算疲劳偏置（封顶 +20）；醒来时的起床气分 0–3 级，只给事实不给语气。 |
| 没装桌宠 / 没装 feiyu-life | 对应部分自动降级 / 禁用，其余照常。 |

## 安装

**从 GitHub 安装（推荐，0.2.0）**

```jsonc
// profile 的 dependencies 里加（二选一）：
"dsh-deepsleep": "github:Emerson01073/dsh-deepsleep#v0.2.0"   // 锁版本
"dsh-deepsleep": "github:Emerson01073/dsh-deepsleep"          // 跟 main
```

并把这个包名加进 profile 的 bundles 列表，重启宿主。

**从 npm / 插件市场安装（正式分发）**

```bash
# 在宿主的 profile 里加依赖并启用（具体命令以宿主插件管理器为准）
# dependencies 加： "dsh-deepsleep": "^0.2.0"
# 并在 profile 的启用列表（bundles）里加上 "dsh-deepsleep"
```

**本地开发（link 安装）**

1. profile `package.json` 的 `dependencies` 加：`"dsh-deepsleep": "link:<你的插件目录>"`
2. profile 的 bundles 列表加上 `"dsh-deepsleep"`
3. 在 `node_modules` 下为该目录建 Junction（Windows）/ 符号链接（Linux/macOS）
4. 重启宿主（插件在 `apply` 时注册工具与 HTTP 路由）

重启后在宿主日志里能看到：`睡眠中枢已就绪`、`注册了 6 个工具`、`状态页 …?token=***`。

## 数据存在哪

宿主主目录 = 环境变量 `DSH_HOME`（未设置时缺省 `~/.dsh`）：

| 文件 | 说明 |
|---|---|
| `<home>/deepsleep/state.json` | **单一真相**：当前相位、期限、打断计时、失眠、惯性、40 条 history。原子写（tmp + rename）。 |
| `<home>/deepsleep/events.jsonl` | 追加式事件流水（睡 / 醒 / 期限变化 / 离线补算…），2MB 上限、超出保留最后 4000 行。 |
| `<home>/deepsleep/token` | API 令牌（64 位十六进制，自动生成；写入时 `chmod 600`）。 |
| `<home>/deepsleep/state.json.corrupt-<时间>.json` | 仅当状态文件损坏时出现：损坏原文的备份（启动时另存并写日志）。 |
| `<home>/deepsleep/feiyu-vitality.json` | 可选：feiyu-life 适配包写出的 vitality 契约（带 `schemaVersion: 1`）。 |

## 和桥接怎么接（三种事件就够）

所有上报都走 HTTP，**带请求头** `x-deepsleep-token`（URL 里的 token 对 POST 一律无效）：

```
私聊来消息  → POST /host-deepsleep/api/activity {"surface":"private"}   # 叫醒她（醒不醒她定）
群里有消息  → POST /host-deepsleep/api/activity {"surface":"group"}     # 只记时间，不唤醒
桌宠被点醒  → POST /host-deepsleep/api/activity {"surface":"pet"}       # 记一次打断
她要睡了    → POST /host-deepsleep/api/nap {"kind":"nap"|"deep"}        # 桌宠跟着睡
她醒了      → POST /host-deepsleep/api/wake {}                          # 桌宠跟着起
```

`surface` 缺省按 `private` 处理（旧桥接兼容）；**写错的 surface 会返回 400**，不会被静默当成私聊。
`kind` 只接受 `nap` / `deep`（大小写、空白宽松）；`minutes` 必须是正数。

## HTTP 接口

前缀 `/host-deepsleep`，全部需要 token。**POST 只认请求头 `x-deepsleep-token`**；GET（状态页、state、stats）可用请求头或 `?token=`。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/host-deepsleep?token=…` | 只读状态页（HTML 不内嵌 token，页面脚本从地址栏读 token） |
| GET | `/host-deepsleep/api/state` | 读状态（`?detail=1` 附带 week / debt / bias / energy / vitality） |
| GET | `/host-deepsleep/api/stats` | 最近几天的作息统计 + 睡眠债 |
| POST | `/host-deepsleep/api/nap` | `{minutes?, kind?:'nap'\|'deep', note?}` 她决定睡下 |
| POST | `/host-deepsleep/api/wake` | `{reason?}` 她决定醒来（或闹钟到点） |
| POST | `/host-deepsleep/api/activity` | `{surface:'private'\|'group'\|'pet'\|'bili', note?}` |
| POST | `/host-deepsleep/api/insomnia` | `{minutes?, note?}` 睡不着 |

响应：成功 `200 {ok:true, …}`；token 无效 `401`；参数 / JSON 非法 `400`；请求体超 16KB `413`；路由不存在 `404`；内部错误 `500`（并写日志）。
令牌比较用常量时间；响应带 `cache-control: no-store`、`referrer-policy: no-referrer`；状态页带严格 CSP。

### `GET /api/state` 的 `summary`（桥接按这些字段做判断）

| 字段 | 含义 |
|---|---|
| `phase` / `sleeping` | `awake` / `nap` / `deep`；睡没睡 |
| `since` / `until` / `remainMin` / `asleepMin` | 这一觉的起点、到期时刻、还剩几分钟、已经睡了多久 |
| `scheduled` | **有没有到期时间**（有 = 中枢到点会自己叫她） |
| `ownAlarm` | 那个期限是不是**她自己说的**（`naturalWake`、窗口兜底都不算） |
| `naturalWake` / `auto` | 期限来自睡眠周期 / 来自作息窗口 |
| `putBackCount` / `interrupted` / `interruptedForSec` | 桌宠被点醒几次、这一轮按回倒计时 |
| `inertia` / `inertiaLevel` | 醒来后还有几次「被找」带困意 |
| `wakeReason` / `lastNapEndAt` | 上次为什么醒、什么时候醒的 |
| `awakeMin` | 醒着时长（分钟） |

**给外部桥接的规矩**：`scheduled=true` 时这一觉由中枢自己收尾，外部只读、不许 `POST /wake` 替她叫醒 ——
否则「一个群没潜水」就能把她设的闹钟作废。只有 `until=0`（不设期限）时才需要外部拉一把。

### Agent 工具

`deepsleep_state`（只读）、`deepsleep_nap`、`deepsleep_wake`、`deepsleep_stats`、`deepsleep_insomnia`、`deepsleep_report`。
可以在配置 `tools` 里逐项关掉：`"tools": { "deepsleep_report": false }`。

## 配置

```jsonc
{
  "napMinutes": 15,          // 打盹基准时长（午间 15；白天短盹上限 20）
  "deepMinutes": 0,          // 夜觉默认时长，0 = 不设期限（走自然醒）
  "targetSleepHours": 7.5,   // 睡眠目标（小时，1–16，一位小数）：睡眠债与统计按它算
  "statsDays": 7,            // deepsleep_stats 默认看最近几天（1–30）
  "putBackMs": 120000,       // 桌宠被点醒后多久没人找她 → 按回睡姿（默认 2 分钟，30s–60min）
  "tickMs": 5000,            // 状态机节奏（1s–60s）
  "apiToken": "",            // 空 = 自动生成并落盘；填了就固定用它
  "offlineRepairRatio": 50,  // 离线段折算进睡眠债的抵扣比例（0–100，默认 50）
  "offlineMinGapMs": 300000, // 停机多久算「离线」（默认 5 分钟）
  "naturalWake": {           // 夜觉不指定时长时的自然醒
    "enabled": true, "targetMinutes": 480, "minMinutes": 420,
    "maxMinutes": 570, "cycleMinutes": 90, "jitterMinutes": 10
  },
  "window": {                // 作息窗口兜底（默认关）：只接管她自己没决定的状态
    "enabled": false, "sleepStart": "23:30", "sleepEnd": "07:30",
    "jitterMinutes": 30, "graceMinutes": 0
  },
  "pet": {                   // 旧版直连桌宠（默认关；一般由 dsh-pet-deepsleep 管桌宠）
    "enabled": false, "petId": "main", "basePath": "", "origin": "", "recheckMs": 300000
  },
  "tools": {},               // 逐项关工具：{ "deepsleep_report": false }
  "feiyuLife": { "enabled": true, "staleMs": 21600000 }  // feiyu-life 适配，陈旧 6h 后回退本地
}
```

`pet.basePath` 留空 = 用内置的旧版桌宠接口前缀（host-pet 0.4.x 的挂载点）；桌宠换了挂载点时填写。

## 兼容与版本矩阵

| 包 | 版本 | 关系 |
|---|---|---|
| dsh-deepsleep | 0.2.0 | 核心（本包），可单独运行 |
| dsh-feiyu-deepsleep-adapter | 0.2.0 | 可选：写 `feiyu-vitality.json`（`schemaVersion: 1`）给核心读；不装则核心本地推算 |
| dsh-pet-deepsleep | 0.1.x | 可选：负责桌宠睡眠同步；不装则桌宠部分禁用 |

- 契约 `feiyu-vitality.json` 带 `schemaVersion`（当前 `1`）。核心收到不认识的版本按「不可用」处理并回退本地推算；旧版适配包写出的无版本字段契约按 v1 兼容。
- 运行环境：Node ≥ 20；宿主需要 `tools` 注入（HTTP 面用 `webServer` 软取，没有也能只靠工具驱动）。

## 已知限制与坑（都是实测过的，不是想象）

1. **不要用热重载**：热重载（禁用→启用）时旧实例的前缀路由可能还没释放（`duplicate prefix route`）。插件对 HTTP 路由有 60 秒重试兜底，但改完建议直接重启宿主。
2. **桌宠配置不能随手改**：旧版桌宠的 `PUT /config` 会重建白名单并重启 Helper。所以本插件**不写桌宠配置**；睡眠的「停动画」靠桌宠自己的 sleep 语义。有测试钉着「绝不写桌宠配置」。
3. **点击检测是长轮询**（`GET /state?since=&timeout=`），点醒事件基本即时（实测 ~382ms）。
4. **被人点击不算她醒**：桌宠是窗口，她是人；两者状态分开记。
5. **私聊「叫醒」不等于「她醒了」**：插件只把 private 记为活动；醒不醒由 agent 回合自己决定。
6. **状态文件是单一真相**；损坏时会另存 `state.json.corrupt-*.json` 并写 warn 日志，然后按全新状态启动（不会静默失忆）。写盘失败同样会写 warn 日志（同一错误只报一次），内存状态继续。
7. **令牌是本地密钥**：存在 `<home>/deepsleep/token`（明文，写入时尽量收紧权限）；单用户本机场景请勿把状态页 URL 外传。
8. **跨重启**：进程内定时器不保留，状态从 state.json 恢复；打断计时按时间戳重算，可能立刻触发一次按回睡姿（预期行为）。
9. **夏令时 / 改系统时间**：`until` 是绝对时间戳，改表会让到期时间偏移。
10. **多桌宠**：`petId` 已参数化，但只在单只（`main`）上验证过；多只未实测。
11. **状态页 / 接口的本地性**：HTTP 面挂在宿主 webServer 上（默认 127.0.0.1）；不假设公网暴露。

## 发布清单（0.2.0 已完成 / 仍待补）

- [x] LICENSE 文件、版本号、CHANGELOG、README（使用者向）
- [x] HTTP 面契约测试、输入校验、状态损坏留痕、令牌收紧、tick 防重入
- [x] `package.json` 的 `repository` / `homepage` / `bugs`（已指向 https://github.com/Emerson01073/dsh-deepsleep）
- [ ] 插件市场元数据（displayName / icon / 分类，按市场规范补齐）
- [ ] 全新 profile 冷启动实测（无桌宠、无 feiyu 适配、无历史状态）

## 测试

```bash
npm test    # 71 条：状态机 / 时长 / 阶段 / 群聊不醒 / 按回 / 失眠 / 到期 / 离线折算 / 惯性 / 契约版本 / HTTP 面 / 状态损坏 / 输入校验
```

## 许可

MIT © 2026 奥奥。见 [LICENSE](./LICENSE)。
