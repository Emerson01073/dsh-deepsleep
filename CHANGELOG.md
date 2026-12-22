# Changelog

## 0.2.0 — 2026-12-22（发布就绪加固）

### 加固
- HTTP 面：POST 只认请求头 token（URL 里的 token 不再放行）；状态页不再内嵌 token（页面脚本从地址栏读取）；响应加 referrer-policy。
- 输入校验：未知 surface、非法 kind、非正数 minutes 返回 400（同时保留缺省 surface = private 的旧客户端兼容）。
- 状态文件：损坏（非法 JSON / 缺 phase）先另存 `state.json.corrupt-<时间>.json` 并写 warn 日志，再按全新状态启动；写盘失败也写日志（同一错误只报一次）。
- 令牌文件写入时尽量 chmod 600（Windows 上为 no-op）。
- tick 加防重入 + catch（异步 tick 超时不再可能重叠 / 未捕获异常）。
- 旧版直连桌宠的接口前缀可配置（`pet.basePath`）；`targetSleepHours` / `statsDays` 进正式配置（带范围校验）。
- 契约 `feiyu-vitality.json` 加 `schemaVersion: 1`；核心遇不认识的版本回退本地推算（旧契约无版本字段按 v1 兼容）。
- 日志：注册工具数与名字按实际输出（6 个，含 deepsleep_stats）。

### 发布工程
- 新增 LICENSE（MIT）、本 CHANGELOG；README 重写为面向使用者（配置表、API 表、路径/令牌规则、已知限制、版本矩阵）。
- package.json 增加 author、files 收进 LICENSE / CHANGELOG。
- 新增测试：HTTP 契约（9 条）、输入校验/配置/状态损坏/写盘失败（7 条）、契约版本（2 条），共 71 条。

### 待补（发布后）
- package.json 的 repository / homepage / bugs；插件市场元数据（displayName / icon / 分类）；全新 profile 冷启动实测。

---

以下为 0.1.0 开发期的原始 README（开发记录存档，部分旧默认值已变化，以现行 README 为准）。

# dsh-deepsleep

睡觉是睡觉。给「有一个一直在线的 agent + 可选一只桌宠」的配置用的睡眠中枢：她打盹/睡下，桌宠跟着睡；私聊能叫醒她，醒不醒她定；群聊永远不叫；桌宠被点醒了，2 分钟没人找她就自己按回睡姿。

它不依赖某个 QQ 桥接的内部结构 —— 任何桥接（甚至一个 shell 脚本）只要会 POST 三种事件就能接进来。

## 它做什么

| 规则 | 行为 |
|---|---|
| 睡不睡、打不打盹 | **她自己决定**。插件不做任何强制触发，也没有定时叫睡。 |
| 睡着时群聊 | 不唤醒，只记一笔时间。消息该留着留着。 |
| 睡着时私聊 | 叫得醒她；**醒不醒是她的判断**（继续睡 / 聊 / 被吵得睡不着）。 |
| 桌宠 | 她睡 → 桌宠睡下；她醒 → 桌宠起床。 |
| 桌宠被点醒 | 记一次「打断」。2 分钟（可配）内没人私聊她 → 桌宠按回睡姿，**她仍在睡**。她要是跟人聊起来了 → 不再按回去。 |
| 失眠 | 记次数和期限，不强制任何行为；桥接可据此调情绪/疲劳。 |
| 没装桌宠 | 桌宠部分整体禁用（`available:false`），其余照常。 |

## 安装

本地插件（和 `dsh-better-ears` 同一套方式）：

```bash
# 1) 让 profile 认这个包（link 到本仓库目录）
#    ~/.dsh/profiles/desktop/package.json 的 dependencies 里加：
#    "host-deepsleep": "link:D:/工作区/plugins/host-deepsleep"
# 2) 让 profile 加载它（cordis patch 或插件管理器的 enable）
#    cordis.patch.yml 加：
#    - insert:
#        - id: dsh-deepsleep
#          name: dsh-deepsleep
# 3) 重启宿主（插件在 apply 时注册工具与路由）
```

设置页里能看到 `host-deepsleep` 的开关；状态页 `http://127.0.0.1:<port>/host-deepsleep?token=…`（令牌见 `~/.dsh/deepsleep/token`）。

## 接口

所有上报都要带 token：`x-deepsleep-token: <~/.dsh/deepsleep/token>`。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/host-deepsleep/api/state` | 读状态（醒着/打盹/夜觉、剩余、打断、按回次数、失眠、桌宠可用性） |
| POST | `/host-deepsleep/api/nap` | `{minutes?, kind?:'nap'|'deep', note?}` 她决定睡下 |
| POST | `/host-deepsleep/api/wake` | `{reason?}` 她决定醒来（或闹钟到点） |
| POST | `/host-deepsleep/api/activity` | `{surface:'private'|'group'|'pet', note?}` 有人私聊 / 群里说话 / 桌宠被点 |
| POST | `/host-deepsleep/api/insomnia` | `{minutes?, note?}` 睡不着 |

Agent 工具：`deepsleep_state`、`deepsleep_nap`、`deepsleep_wake`、`deepsleep_insomnia`、`deepsleep_report`。

### `GET /api/state` 的 `summary`（桥接按这些字段做判断）

| 字段 | 含义 |
|---|---|
| `phase` / `sleeping` | `awake` / `nap` / `deep`；睡没睡 |
| `since` / `until` / `remainMin` / `asleepMin` | 这一觉的起点、到期时刻、还剩几分钟、已经睡了多久 |
| `scheduled` | **有没有到期时间**（有 = 中枢到点会自己叫她） |
| `ownAlarm` | 那个期限是不是**她自己说的**（`naturalWake`、窗口兜底都不算） |
| `naturalWake` / `auto` | 期限来自睡眠周期 / 来自作息窗口 |
| `putBackCount` / `interrupted` | 桌宠被点醒几次、这一轮按回倒计时 |
| `inertia` / `inertiaLevel` | 醒来后还有几次「被找」带困意 |
| `wakeReason` / `lastNapEndAt` | 上次为什么醒、什么时候醒的 |

**给外部桥接的规矩**：`scheduled=true` 时这一觉由中枢自己收尾，外部只读、不许 `POST /wake` 替她叫醒 ——
否则「一个群没潜水」就能把她设的闹钟作废。只有 `until=0`（不设期限）时才需要外部拉一把。

## 事件流水（`~/.dsh/deepsleep/events.jsonl`）

每次**睡/醒或期限变化**追加一行，`state.json` 里的 `history` 只留 40 条、会被整份覆盖，这份不会：

```json
{"at":1765..., "source":"nap", "phase":"nap", "prevPhase":"awake", "kind":"nap",
 "until":1765..., "naturalWake":false, "ownAlarm":true, "auto":false,
 "wakeReason":"", "note":"吃完有点困"}
```

`source` ∈ `nap` / `wake` / `expire` / `put-back` / `window` / `activity` / `pet` / `offline`。
上限 2 MB，超了保留最后 4000 行。查一句话：

```bash
node -e "require('fs').readFileSync(require('os').homedir()+'/.dsh/deepsleep/events.jsonl','utf8').trim().split('\n').forEach(l=>{const e=JSON.parse(l);console.log(new Date(e.at).toLocaleString('sv-SE'),e.source,e.prevPhase||'-','->',e.phase,e.ownAlarm?'(自己的闹钟)':'')})"
```

## 和桥接怎么接（三种事件就够）

```
私聊来消息  → POST /activity {surface:'private'}   # 叫醒她（醒不醒她定）
群里有消息  → POST /activity {surface:'group'}     # 只记时间，不唤醒
她要睡了    → POST /nap {kind:'nap'|'deep'}        # 桌宠跟着睡
她醒了      → POST /wake {}                        # 桌宠跟着起
```

surfcore 桥接已经这么接了：装了本插件就把桌宠交给插件管，没装就退回桥接自己的桌宠同步，两边不会抢同一只桌宠。

## 配置（插件 config）

```jsonc
{
  "napMinutes": 15,        // 打盹默认时长（午间 15，其他时段 ×0.8；白天短盹，长睡留给夜间 deep）
  "deepMinutes": 0,        // 夜觉默认时长，0 = 不设期限，睡到她自己醒
  "putBackMs": 120000,     // 桌宠被点醒后多久没人找她 → 按回睡姿（默认 2 分钟）
  "tickMs": 5000,          // 状态机节奏
  "apiToken": "",          // 空 = 自动生成并写到 ~/.dsh/deepsleep/token
  "pet": { "enabled": false, "petId": "main", "recheckMs": 300000 },
  "tools": { "deepsleep_report": false },
  "feiyuLife": { "enabled": true, "staleMs": 21600000 }
}
```

## 风险提示（都是实测过的坑，不是想象）

1. **桌宠配置不能随手改**。`PUT /dsh-pet-7340/config` 会重建白名单并 `requestRestart()` —— 每次打盹都重启一遍桌宠 Helper。所以本插件**不写桌宠配置**：睡眠的「停动画」是靠桌宠自己的 sleep 语义（睡着时它从自动来源里被摘掉、手动动画被拒），而不是靠改配置。这条纪律有测试钉着：`test/pet.test.js` 的「绝不写桌宠配置」会把任何非 GET 且目标不是 `/sleep|/wake` 的请求判成失败。
2. **「禁用工作同步/桌面观察」只能做到视觉层面**。不关 `workStatusEnabled` / `automationSilent`，睡着时那些叶子照常更新，只是睡姿下不显示。实测「真停掉的」比想象的多：全睡时余额轮询整拍跳过（`command-balance.ts:32` / `loops.ts:94`）、待办提醒跳过（`todo-reminders.ts:75`）、聊天被拒回「我在睡觉」（`command-chat.ts:39`）、碎碎念变梦话（日志 `梦话生成成功`）。剩下唯一的开销是 workStatus 叶子：一轮工具调用写一次，纯内存、无网络；dsh-pet 里没有任何 `desktopCapturer`/`screenshot` 实现，所以「桌面观察」本身没有可关的东西。真要物理静默只有一条路：写 `automationSilent`（`index.ts:229` 每次现读配置）→ 一次 Helper 重启，只值得挂在「连续夜觉 ≥2 小时」上，不该挂在每次打盹上。
3. **点击检测是长轮询**（`GET /state?since=&timeout=`，不是 3 秒一拍）。dsh-pet 在版本没变时把请求挂住，任意叶子被写就立刻应答，所以点醒是「写叶子那一下」就知道。实测：POST 叫醒 → 插件记到打断 **382 ms**（旧实现 0~3000 ms）。旧的 3 秒轮询只作为「长轮询断线」时的兜底节奏（每次 tick 重挂一次，不会堆请求）。
4. **被人点击不算她醒**。这是刻意的：桌宠是窗口，她是人。两者状态分开，才不会出现「桌面点一下就当她起床了」。
5. **私聊「叫醒」不等于「她醒了」**。插件只把 private 记为活动；醒不醒由 agent 回合里自己决定，插件不做推断。
6. **令牌文件是明文**（`~/.dsh/deepsleep/token`）。只在回环用，但同一台机器上的其它进程读得到；`apiToken` 留空时它会重新生成并落盘。
7. **状态文件是单一真相**（`~/.dsh/deepsleep/state.json`）。多实例同时写会互相覆盖；一台机器只该有一个宿主在跑这个插件。
8. **睡眠状态不跨重启保留进程内定时器**：宿主重启后从 state.json 恢复阶段，但「打断计时」会按时间戳重算，可能立刻触发一次按回睡姿 —— 这是想要的行为（重启不该让桌宠永远醒着）。
9. **夏令时/改系统时间**：`until` 是绝对时间戳，改表会让到期时间偏移。
10. **对桥接的硬依赖只有一个文件**：`~/.dsh/deepsleep/token`。读不到就整体退回桥接内置逻辑，不会报错、不会卡唤醒。

## 还能加什么（按性价比排序）

1. **作息统计**：入睡/醒来/被打断的时间序列已经存在 state.history 里，攒一周就能画「她这周睡了几个小时、被叫醒几次」，也可以反向调节情绪底噪。
2. **睡眠债**：连续几天 `asleepMin` 不足 → 提高疲劳基线、让打盹更容易被自己主动发起（仍然不强制）。
3. **被叫醒的语气分级**：把「第几次被叫醒 / 睡了多久 / 是否失眠」喂给唤醒提示词，让起床气有梯度（第一次迷糊、第三次真烦）。桥接已经在注入 `【你正在打盹】`，加两个数字就够。
4. **群聊缓冲转私聊摘要**：睡着时群里的话只记录不唤醒；醒来时给一条「你睡着时群里在聊这个」的摘要，比逐条塞未读省 token。
5. **桌宠侧的真实点击事件**：现在是轮询，如果 dsh-pet 愿意在点击时 POST 一次 `surface:'pet'`，延迟能从 3 秒降到即时（需要改桌宠插件，不建议）。
6. **多宠物**：`petId` 已经参数化，多只桌宠时按 `petId` 分别睡/醒。
7. **跨平台跟随**（B站/微博私信）：事件接口不认平台，桥接多平台时都报 `private` 即可。
8. **睡眠白名单**：允许「某个人私聊不叫醒她」（比如凌晨的外卖电话），用 speaker id 过滤后不下发 private 事件。

## 测试

```bash
npm test          # 52 条：状态机 / 时长 / 阶段 / 群聊不醒 / 按回 / 失眠 / 到期 / 离线折算 / 惯性分级 / 契约读取
```

宿主侧（桥接）另有 `surfcore` 的 `scripts/test-sleep-silence.mjs`：睡着时自动唤醒静默、闹钟能叫醒、私聊仍醒、目的回合跳过、桌宠同步/回滚。

## 2026-12-12 追加（本轮已实现）

- `lib/stats.js`：睡眠区间重建、按天分摊、每天睡了多久/醒几次/打断几次/失眠几次、3 天睡眠债 → 疲劳偏置（封顶 +20）。
- `wakeBias()`：起床气 0~3 级（只看事实：睡多久 / 被打断几次 / 是否失眠）。
- 工具 `deepsleep_stats`、接口 `GET /stats`；`state` 里直接带 `bias` / `week` / `debt`。
- 多宠物：`pet.petId` 已参数化（默认 `main`），多只时按 id 分别睡/醒。
- 多平台：事件接口不认平台，B站/微博/其它私信都报 `surface:"private"` 即可；群聊一律报 `group`。

### 还没做/没验的

- **睡眠债没有自动接到情绪轴**：现在只作为 `debt.bias` 暴露（工具里看得到），桥接可以读来抬疲劳基线，但默认没接。
- **只验证过单只桌宠**（本机只有 `main`）。

## 2026-12-12 第二轮（睡姿对齐 + 长轮询）

- **睡姿读错位置**（实测 bug）：`dsh-pet` 0.4.9 把睡姿写在**每只宠物**的叶子 `pets.<id>.sleep.data`，全局 `sections` 里没有 `sleep`。之前读 `sections.sleep` 永远拿 `null` → 「桌宠被点醒」一次也发现不了，5 分钟按回睡姿从来没触发过。已改读 `pets.<id>.sleep.data`（`data:null` = 这个宿主周期里没睡过 = 没在睡），旧路径留兜底。
- **启动补推睡姿**：桌宠的睡眠态是内存态（`SleepStore`，重启即空）。宿主重启时她本来就在睡 → 插件现在会把睡姿补推一次，否则桌宠一直醒着碎碎念，看着像「没接上」。
- **探测退避**：桌宠 Helper 比宿主晚 1~2 秒起来。探测失败后改 2s→4s→…→`recheckMs` 退避重试，不再一撞就等 5 分钟；成功时清空 `reason`（否则 `available:true` 会和「不可用（no-config）」同时显示）。
- **点醒检测改长轮询**：见风险提示第 3 条，实测 382 ms。
- **路由重试放宽到 60 秒**：热重载（禁用→启用）时旧实例的 prefix 路由可能还没释放（`duplicate prefix route`）。**这个插件不要用热重载**，改完直接重启宿主；重试窗口只是兜底。
- 测试 34 条（新增：真实配置形状 / 睡姿叶子位置 / `data:null` / 启动补推 / 长轮询参数与解析 / 绝不写配置）。

## 2026-12-13 feiyu-life 适配（独立平行插件包 + 契约文件）

- **目的**：装了 `dsh-feiyu-life`（以及独立适配包 `dsh-feiyu-deepsleep-adapter`）就同步它的 vitality（精力/睡眠债/压力/社交需求）；没装、读不到、或契约陈旧时，自动回退 deepsleep 本地按近 3 天缺觉推算。两套口径不再双写进同一快照。
- **拆分**：规整 feiyu-life 落盘结构的逻辑在独立包 `dsh-feiyu-deepsleep-adapter`（`lib/reader.js`）；deepsleep 核心只读它写出的契约文件，不直接依赖 feiyu-life 的内部文件名与字段。摘了独立包，契约缺失，核心照常工作。
- **契约文件**：`~/.dsh/deepsleep/feiyu-vitality.json`，由独立包周期性原子写入；核心读取器校验 `energy`(0–100)、`sleepDebtMinutes`(0–1440)、`stress`(0–100)、`socialNeed`(0–100)，越界夹紧。文件缺失 / JSON 损坏 / 结构非法 / `energy` 非法 / 超过 `staleMs`（默认 6 小时）未更新 → 一律判不可用，回退本地。
- **相位不被反推**：睡/醒状态只认 deepsleep 自己的状态机；feiyu-life 只贡献精力与附属 vitality，不会反过来把中枢置成睡/醒，避免两套睡醒双写。
- **快照出口**（`?detail=1`）：`energy`、`vitalitySource:"feiyu-life"|"local"`、`vitality:{stress,socialNeed,sleepDebtMinutes}`、`debt.source / debt.sleepDebtMinutes`。
- **配置**：`feiyuLife.enabled`（默认开）、`feiyuLife.staleMs`（默认 21600000ms = 6h）。

## 2026-12-12 第三轮（审查修复：正确性 + 省 token）

- **窗口夜觉种类修正**：作息窗口兜底在凌晨（23 点后 / 上午前）入睡，现在判为 `deep`（夜觉），不再一律记成 `nap` 打盹；自然醒周期也只对夜觉生效。
- **重复自动上报不再续期 / 撑 history**：已经在睡又收到一次没给时长的自动/桥接 `nap` 上报，保持原期限、原入睡起点，也不新开一段历史（之前 30s 一拍重复上报会把 history 撑大、把睡眠区间切碎）。明确给了时长才算调整。
- **群活动延迟落盘**：睡着时群里说话只更新内存里的 `groupAt`，不再每条都原子重写 `state.json`；下一次真正的状态变更一并写盘。
- **`/state` 瘦身**：默认快照只回 `summary + pet`；`week / debt / bias / energy` 这些低频数据只有 `GET /state?detail=1` 或走 `/stats` 时才算、才回。`deepsleep_state` 工具也不再把整段 JSON 漂亮打印进上下文。
- **默认 `putBackMs` 统一为 2 分钟**：状态机与插件配置两处口径对齐；`/state` 摘要里的按回倒计时按这个值算。
- **醒着不记失眠**：`markInsomnia` 在 `awake` 相位直接忽略，不再累积 `insomniaCount`、不写盘。
- **token 兜底**：宿主没有 `crypto` 时用 `Math.random` 生成令牌，不再产出全 0 字节。
- 测试 42 条（新增：重复 nap 不续期/不写历史、醒着忽略失眠、窗口夜间判夜觉、默认快照不带低频统计）。
