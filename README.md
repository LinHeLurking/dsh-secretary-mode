# 秘书模式（dsh-secretary-mode）

一句话定位：DSH Agent Teams 的「秘书 / 执行」双预设插件——秘书只负责与用户沟通、派单和汇报，所有实质工作（问答分析、设计、查资料、改代码、验证）一律交给执行队友或一次性子代理完成。

## 兼容版本

同一份插件支持 DSH `0.2.2-rc.1` 和 `0.2.2-rc.5`。插件根据宿主子代理服务是否提供 `resolveName` 选择接口。

| 行为 | rc.1 | rc.5 |
|---|---|---|
| 派发 | `subagent` 创建普通子代理，`spawn_teammate` 创建 Team 队友 | 统一使用 `subagent`，固定 fresh 后端与 `execution` 预设 |
| 消息 | Team 使用 `send_message({ target, message })`，普通子代理使用 `subagent_send` | 使用 `send_message({ agent, message })`，按 `subagent` 返回的名称寻址 |
| 查询和中断 | Team 使用 `list_agents` / `interrupt_agent`，普通子代理使用 `subagent_list` / `subagent_interrupt` | 统一使用 `list_agents` / `interrupt_agent` |
| 团队任务板 | 在 Web 插件设置中启用内置的 `@deepseek-ai/dsh-experimental-agent-team-profile` 后可用 | 在会话菜单启用 Team 模式后可用 |

## 功能清单

- **双预设**：`secretary`（秘书模式，order 5）与 `execution`（执行模式，order 6）。秘书 preset 裁掉全部开发工具，只留协调面；执行 preset 保留标准开发工具（bash/fs/search/jobs/schedule/skill/plan-mode/web 等）。
- **秘书侧工具白名单**：保留上表中的派发与协作工具、团队任务板、Goal、`start_followup_session` 和 `skill`。工具仍遵守宿主的准入规则，例如 rc.5 的团队任务工具仅在 Team 模式下开放。秘书不提供 `wait_agent` 和开发工具。
- **轮询熔断**：`list_agents` / `team_task_list` / `team_task_get` 每回合合计限 4 次；超限直接返回熔断提示，引导秘书发进度说明并结束本轮，而不是空转烧回合。
- **send_message 复用计数提醒**：对同一队友的第 3 条追加消息起，工具结果自动附提醒——同一队友上下文只增不减，新任务线应新开队友或改走子代理。
- **Goal 会话预算**：`create_goal` 每个秘书会话限 2 个（含已被清除的，按会话事件流计数），第 3 次起被守卫拒绝并引导改用团队任务板；确需新的长期目标时由用户自行通过 `/goal` 命令创建。persona 同步收紧建 Goal 门槛（仅用户明确要求长期跟进或离场托管才建）与 goal_round 行为规则（无实质进展即结束本回合、禁止造活、第 3 轮标 blocked、新指令优先）。
- **工具描述增强**：`send_message` 和各版本派发工具的描述追加复用纪律与 fresh 上下文说明（纯静态文本，不进缓存前缀）。
- **order-700 提示词段** `secretary:wait-policy`：覆盖团队规范中「Lead 必须等待队友」一句，明确宿主会在队友完成或子代理结算时自动唤醒下一回合。
- **秘书预设启用内置 tool-subagent**：工具配置指定 provider `spawn`、子代理预设 `execution`，并开启 `modelSelection` 让派单可显式指定模型。
- **子代理模型硬守卫**：秘书 scope 注册 `subagent` 调用守卫——缺 `provider`/`model`（禁止静默继承主会话模型，漏传参一律拒绝、不做兜底）或与主会话当前模型相同（经 `requestHeader()` 读取，避免执行子代理吃掉主会话模型配额）一律拒绝，拒绝文案引导按工作区 AGENTS.md 三档策略显式选模型。守卫只挂在秘书 preset scope，标准模式与执行 preset 不受影响。守卫不做任何路由决策，越出宿主 allowlist 的选择由 DSH 自身的模型策略报错。rc.1 例外：`spawn_teammate` 无模型参数、不受此守卫约束，需要模型定界时请在 rc.1 下用 `subagent` 派单。
- **派生约束**：rc.1 的 Team 派发经 `team-delegation` 固定为 fresh 后端与 `execution` 预设，守卫拒绝 `context: "fork"`。

## 协作架构

rc.5 统一使用 `subagent`，继续同一任务时用 `send_message` 按名联系执行者。需要共享任务板时开启 Team 模式，任务的 `owner` 使用子代理名称。任务板更新后，通过 `send_message` 启动需要处理该任务的执行者。

rc.1 的 Team 队友和普通子代理使用以下接口。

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

**本插件不做路由决策**：不分类任务、不推荐模型、不写任何默认模型字段；patch 层只为 tool-subagent 写回 `provider` / `toolName` / `modelSelection` / `agentPreset`。

自 v2.6.0 起，插件在秘书 preset 加了一道**执行前校验**（唯一的例外）：`subagent` 派单必须显式携带 `provider` 与 `model`，且不得与主会话当前模型相同——因为 DSH 的内置兜底是纯继承父会话模型，静默派单会让执行子代理全部吃掉主会话模型配额。漏传参一律拒绝，不做兜底默认。

- 路由**策略**（什么任务用哪档模型）归仓库 `AGENTS.md` 等团队协作规范；守卫拒绝文案只引用该三档原则；
- 路由**机制**（模型列表、allowlist 校验）归 DSH 自身配置；越出 allowlist 的选择由 DSH 层报错。

## 安装

rc.1 的 Team 功能需要先在 Web 插件设置中启用 `@deepseek-ai/dsh-experimental-agent-team-profile`，再安装本插件，让秘书模式的补丁应用到 Team 配置上。

通过 Git URL 安装远端快照，或克隆仓库后链接本地代码进行开发。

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

## 不装 preset 的轻量用法：/secretary-mode 技能

不想换预设、只想要秘书的编排纪律？仓库自带的 `skills/secretary-mode/` 是一个纯技能（skill）：留在标准模式里，新会话输入 `/secretary-mode` 即可让模型按秘书纪律工作。

**适用场景**：你想要标准模式的完整工具兼容性（开发工具、插件生态一概不动），又愿意放弃 preset 版的硬护栏——轮询熔断、Goal 预算、模型守卫这些由插件强制执行的机制，技能版一律没有，只剩文本纪律，靠自觉遵守。

**获取方式**（无需安装本插件）：

1. 克隆仓库：`git clone https://github.com/LinHeLurking/dsh-secretary-mode.git`；
2. 把仓库里的 `skills/secretary-mode/` 整个目录拷到宿主的技能目录，例如用户级技能目录 `~/.agents/skills/secretary-mode/`（项目级 `.agents/skills/` 目录也可以）；
3. 开一个新会话，输入 `/secretary-mode` 调用。

**与 preset 版的取舍**：preset 版用工具守卫把纪律变成硬约束——秘书 preset 裁掉开发工具、轮询超限直接熔断、Goal 超预算拒绝创建、派单缺模型参数拒绝执行；技能版只在提示词层面立规矩，模型可以无视，也没有任何预算与熔断。纪律一样，约束强度天差地别：管得住自己的会话用技能版就够，管不住的请回 preset 版。

## 升级步骤

1. 改插件代码 / `cordis.patch.yml`，按需 bump `package.json` 的 `version`。
2. Git 安装重新执行安装命令，检查宿主报告的应用状态。若宿主提示需要重启，重启原来的 `dsh web` 进程。本地 link 安装的源码改动需要宿主重新加载。
3. 创建新会话验证更新。已有会话保持其预设版本。
4. 升级 DSH 本体后若被兼容性门槛拦截，先验证新版本，再扩展 `engines.dsh`。

## 兼容性测试

分别将 `DSH_TEST_RUNTIME` 指向两版已安装的 `@deepseek-ai/dsh` 包目录，再运行下列命令。测试在临时配置里加载真实运行时，用本地模型适配器验证派发和回传，无需模型凭据。

```bash
DSH_TEST_RUNTIME=/absolute/path/to/node_modules/@deepseek-ai/dsh \
  node --test test/installed-runtime.test.mjs
```

## 版本历史

- **2.6.0**：子代理模型硬守卫——秘书 preset 的 tool-subagent 开启 `modelSelection`，新增秘书 scope 守卫：`subagent` 派单缺 `provider`/`model` 或与主会话当前模型相同（经 `requestHeader()?.config` 读取，rc.1/rc.5 一致）一律拒绝，拒绝文案引用 AGENTS.md 三档模型策略；persona 同步补派单模型条文。纯校验、不做路由决策、不做兜底默认；标准模式不受影响。
- **2.5.1**：修复秘书 goal 滥用——persona 明确建 Goal 门槛（仅用户明确要求长期跟进或离场托管才建，普通任务走团队任务板）、objective 必须自包含（当前状态、下一步动作、完成/停止条件）与 goal_round 行为规则（无实质进展一句话结束本回合、禁止造活、第 3 轮标 blocked、新指令优先）；`create_goal` 加会话级预算（每会话 2 个，含已清除），超限拒绝并引导改用任务板。
- **2.5.0**：适配 rc.1 和 rc.5；消息提醒兼容两版参数，查询限额修正为完整允许 4 次。
- **2.4.1**：拆除模型控制——tool-subagent 的 patch 不再携带模型字段，模型路由定界为「策略归仓库 AGENTS.md、机制归 DSH 配置」。
- **2.4.0**：修三个问题——① 内置 tool-subagent-control 注册的 `list_agents` / `send_message` / `interrupt_agent` 与 Agent Team 工具撞名、永远无法共存，改为秘书侧自注册改名版 `subagent_send` / `subagent_list` / `subagent_interrupt`；② `wait_agent` 不返回队友内容、只能探活，秘书空等烧回合，从白名单移除并加轮询熔断；③ `send_message` 对同一队友无限复用导致上下文只增不减，加复用计数提醒（第 3 条起）。
- **仓库初始入库**：`f6af257`（v2.4.1）。
