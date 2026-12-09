# 秘书模式（dsh-secretary-mode）

一句话定位：DSH Agent Teams 的「秘书 / 执行」双预设插件——秘书只负责与用户沟通、派单和汇报，所有实质工作（问答分析、设计、查资料、改代码、验证）一律交给执行队友或一次性子代理完成。

## 功能清单

- **双预设**：`secretary`（秘书模式，order 5）与 `execution`（执行模式，order 6）。秘书 preset 裁掉全部开发工具，只留协调面；执行 preset 保留标准开发工具（bash/fs/search/jobs/schedule/skill/plan-mode/web 等）。
- **秘书侧工具白名单**：`spawn_teammate` / `send_message` / `list_agents` / `interrupt_agent`、团队任务板 `team_task_create/list/get/update`、Goal 三件套 `create_goal/get_goal/update_goal`、`start_followup_session`、`skill`，以及 `subagent` 与自注册的 `subagent_send` / `subagent_list` / `subagent_interrupt`。**不提供 `wait_agent`**。
- **轮询熔断**：`list_agents` / `team_task_list` / `team_task_get` 每回合合计限 4 次；超限直接返回熔断提示，引导秘书发进度说明并结束本轮，而不是空转烧回合。
- **send_message 复用计数提醒**：对同一队友的第 3 条追加消息起，工具结果自动附提醒——同一队友上下文只增不减，新任务线应新开队友或改走子代理。
- **工具描述增强**：`send_message` / `spawn_teammate` 的描述追加复用纪律与 fresh 上下文说明（纯静态文本，不进缓存前缀）。
- **order-700 提示词段** `secretary:wait-policy`：覆盖团队规范中「Lead 必须等待队友」一句，明确宿主会在队友完成或子代理结算时自动唤醒下一回合。
- **patch 启用内置 tool-subagent**：agent-team-profile 曾全局禁用一次性子代理工具，本插件的 patch 层重新启用它（provider `spawn`、工具名 `subagent`、挂在 `execution` 预设下）。
- **派生约束**：秘书 spawn 队友强制 fresh 后端 + `execution` 预设（`team-delegation` 拦截激活实现）；`spawn_teammate` 带 `context: "fork"` 的调用被守卫直接拒绝。

## 协作架构：named teammate vs 一次性 sub-agent

| | 一次性 sub-agent（默认） | named teammate（spawn_teammate） |
|---|---|---|
| 生命周期 | 用完即弃，不占团队名册 | 按名字寻址，长期存在于名册 |
| 上下文 | 每次 fresh，自包含 | 同一会话内只增不减 |
| 结果回传 | 结束时最后一条文本随结算通知自动回到秘书 | 完成/发消息时宿主唤醒秘书下一回合 |
| 追问 | **可以**：`subagent_send` 对运行中的子代理是 steer（下一步收到），对已结算的是冷恢复（带自身历史继续）；`subagent_list` 列出本会话全部子代理；`subagent_interrupt` 打断运行中的 | 同一任务线内的追加与纠偏继续 `send_message` 给原队友 |
| 适用 | 边界清晰的独立任务：调研、实现、验证、分析 | 需要任务板写域协调、需要按名字反复追加、或同一任务线要迭代多轮 |

派单默认走一次性 sub-agent；只有满足「任务板写域协调 / 长期按名寻址 / 任务线多轮迭代」之一才 spawn 队友。秘书派生的队友与子代理统一使用 `execution` 预设。

## 行为规则（秘书侧，由提示词 + 工具守卫共同落实）

- **派单范围边界**：派单必须写明可以读哪些路径与文件、明确不做什么、最多几轮探索、先交付哪一步。没有边界的派单一律不许发。
- **复用纪律**：同一任务线内的追加与纠偏发给原队友；换任务、换交付物、或该队友已承接 3 段以上任务时，新开 fresh 队友或改走子代理，并附 10 行以内背景摘要（目标、关键路径、已否方案、验收）。
- **轮询熔断**：名册与任务板查询每回合限 4 次，超限被守卫拒绝并收到熔断提示。
- **无 wait_agent**：`wait_agent` 只返回「是否发生了团队变化」、不返回任何队友内容，不能用来等结果，因此白名单不含它。
- **正常收尾**：派发后优先推进不依赖该结果的协调事项；没有可推进的事就给用户发一句进度说明并结束本轮——这是本模式的正常收尾，不是放弃任务。队友完成或子代理结算时宿主会自动唤醒秘书的下一个回合。

## 模型定界声明

**本插件不控制模型。** 秘书、执行队友、一次性子代理都跟随各自会话（子代理跟随父会话）的模型；patch 层只为 tool-subagent 写回 `provider` / `toolName` / `agentPreset`，不写任何模型字段。

- 路由**策略**（什么任务用什么模型）归仓库 `AGENTS.md` 等团队协作规范；
- 路由**机制**（模型列表、sub-agent 默认值）归 DSH 自身配置。

## 安装

三种形态按需选择：git URL 直装最简单（无需本地代码，装的是远端快照）；clone 后本地装适合要改代码的读者（装的是符号链接，改码即所见）。

### 方式一：git URL 直装（推荐）

```bash
dsh plugin --profile web install https://github.com/LinHeLurking/dsh-secretary-mode.git
```

说明：

- 无需本地代码：宿主经 pnpm 把仓库克隆进 store，依赖以 `github:LinHeLurking/dsh-secretary-mode` 形式写进 `~/.dsh/profiles/web/package.json`，并把 `@local/dsh-secretary-mode` 自动登记进 `dsh.profile.bundles`。
- 也接受 `github:LinHeLurking/dsh-secretary-mode` 简写与 `git+ssh://git@github.com/LinHeLurking/dsh-secretary-mode.git` 等 pnpm git 形式；`add` / `i` 与 `install` 等价。
- 安装时宿主做兼容性预检（`engines.dsh` 必须覆盖当前 DSH 运行时版本）。
- 本插件无构建脚本，不需要 `allowBuilds` 白名单；同样的命令也接受 tarball（`.tgz`）与本地目录路径。

### 方式二：clone 后本地装

```bash
git clone https://github.com/LinHeLurking/dsh-secretary-mode.git
cd dsh-secretary-mode
dsh plugin --profile web install .
```

`.` 会被 CLI 按当前目录锚定成绝对路径；pnpm 对本地目录保存为 `link:` 依赖（符号链接），此后在克隆目录里改代码即时可见（重启宿主进程后生效，见「升级步骤」）。bundles 登记与兼容性预检同方式一。

### 方式三：link 开发模式（手工）

在方式二的克隆基础上，手工编辑 `~/.dsh/profiles/web/package.json`：

1. `dependencies` 里加 `"@local/dsh-secretary-mode": "link:<克隆目录的绝对路径>"`；
2. `dsh.profile.bundles` 数组里加 `"@local/dsh-secretary-mode"`。

与方式二产出的结果逐字段一致，两种写法可互换（重跑一次方式二即刷新登记）。

## 升级步骤

1. 改插件代码 / `cordis.patch.yml`，按需 bump `package.json` 的 `version`。
2. 让运行中的宿主看到新版本——**重启 Web 进程（重开 `dsh web` 或重启宿主服务）后生效**：
   - 方式一（git 快照）：先重跑方式一命令让 pnpm 解析远端最新提交（若依赖记录未刷新，先 `dsh plugin --profile web remove @local/dsh-secretary-mode` 再重装），然后重启进程；
   - 方式二/三（link 链接）：文件即时可见，直接重启进程即可。
3. 升级 DSH 本体后若被兼容性门槛拦截（`engines.dsh` 未覆盖新版本），先 bump 插件的 `engines.dsh`；确需临时放行时用精确版本豁免：`dsh plugin --profile web allow-version @local/dsh-secretary-mode@<插件版本> --dsh-version <DSH 版本> --accept-risk`。

## 版本历史

- **2.4.1**：拆除模型控制——tool-subagent 的 patch 不再携带模型字段，模型路由定界为「策略归仓库 AGENTS.md、机制归 DSH 配置」。
- **2.4.0**：修三个问题——① 内置 tool-subagent-control 注册的 `list_agents` / `send_message` / `interrupt_agent` 与 Agent Team 工具撞名、永远无法共存，改为秘书侧自注册改名版 `subagent_send` / `subagent_list` / `subagent_interrupt`；② `wait_agent` 不返回队友内容、只能探活，秘书空等烧回合，从白名单移除并加轮询熔断；③ `send_message` 对同一队友无限复用导致上下文只增不减，加复用计数提醒（第 3 条起）。
- **仓库初始入库**：`f6af257`（v2.4.1）。
