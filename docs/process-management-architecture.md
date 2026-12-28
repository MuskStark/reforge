# 端到端流程管理 — 架构设计（v1）

> 状态：**P0–P3 已实现（2026-11-24）**；**需求承接已实现（2026-11-26，第 21 节）**；**整体交付与逐节点线上化方案已实现（2026-12-14，第 23 节 / 21.7）**；P4（运行期实例引擎）未实施。实现与本文的出入见第 19 节"实现对照"。
> 范围：流程收集完成之后，为**每一个流程**建立一条从分析立项、需求确认、方案设计、系统改造、试运行，
> 到验收上线、运营优化的端到端管理主线，由**PM、CTO、BH（业务经办）**等角色协作推进。
> 岗位与项目角色在界面上一律用英文缩写：PMO 项目管理办公室、CTO、PM 项目经理、BH 业务经办、TH 科技经办（2026-11-25 起，见 4.1）。
> 关系：取代 `followup-plan.md` 的改造期跟进（旧数据自动迁入，旧接口已下线）；与 `collab-architecture.md`
> （运行期实例引擎，未实施）共用同一套用户/成员/事件/任务内核——本文管"改造期"，那份管"运行期"。

---

## 1. 目标与现状差距

**目标**

1. 流程一提交就自动进入标准治理主线，不再依赖管理员逐个手工指派单个跟进人。
2. PM / CTO / BH 职责边界清晰，各有自己的工作入口；评审有记录、交付有基线、进度有度量。
3. 复用并保留既有能力：流程定义与流程图、表单与流程图编辑器、时间线、看板、大屏、液态玻璃设计系统。

**现状（`followup-plan.md` P1+P2）与差距**

| 维度 | 现状 | 目标 |
|---|---|---|
| 管理对象 | 跟进字段内嵌 `processes`，1 流程 = 1 工单 | 独立的"流程项目"，带成员、阶段、关卡、工作项 |
| 角色 | 仅 `admin` + 单个"跟进人" | 项目角色 PM / BH / TH（+ 只读 PMO）× 全局岗位 CTO × 系统管理员 |
| 阶段 | 跟进人自评 5 阶段，无准入准出 | 7 阶段 + 6 个评审关卡，必交付物校验，评审留痕 |
| 分析立项 | 管理员填价值/复杂度/优先级三个等级 | PM 出分析报告（含流程量化指标），CTO 做立项决策 |
| 任务 | 无 | 工作项（任务/交付物/问题/风险），指派、截止、阻塞、依赖 |
| 沟通 | 无 | 评论、@提及、项目简报、通知中心 |
| 流程定义 | 原地覆盖编辑，As-Is 基线易丢 | 版本化：As-Is / To-Be / 已发布 |
| 度量 | 4 个计数 | 阶段漏斗、周期时间、逾期/阻塞、评审积压、流程改善指标 |

---

## 2. 调研结论

> 调研日期 2026-11-23 至 24。方法：检索 + 直读官方文档（BPM / 审批部分另有一轮子任务通读了官方文档源文件）；
> 只写核实过的内容，读到原文与仅见摘要的分别标注。这是一次面向设计的调研，不是多产品横向评测；未覆盖的对象列在 2.4。

### 2.1 看了什么

| 类别 | 对象 | 关注点 |
|---|---|---|
| SaaS | Linear、Jira、Asana、Basecamp | 项目更新与健康度、权限模型、项目角色 |
| 开源 | Plane、OpenProject、Wekan、Leantime、Kanboard、Vikunja、DooTask、Huly | 体量、技术栈、许可证、活跃度 |
| BPM / 审批 | Camunda 8、飞书审批 | 人工任务的指派语义、会签/或签、转交/加签/回退 |
| 方法论 | RACI、BPM 生命周期（Dumas 等） | 角色职责划分、阶段划分 |

**热门开源多人项目管理项目**（GitHub API，2026-11-23 查询）

| 项目 | Stars | 主语言 | 许可证 | 最近提交 |
|---|---|---|---|---|
| Plane | 63,023 | TypeScript | AGPL-3.0 | 2026-11-23 |
| Wekan | 21,175 | JavaScript | MIT | 2026-11-22 |
| OpenProject | 17,656 | Ruby | GPL-3.0 | 2026-11-23 |
| Leantime | 12,139 | PHP | AGPL-3.0 | 2026-11-23 |
| Kanboard | 9,975 | PHP | MIT | 2026-11-23 |
| Vikunja | 6,154 | Go | AGPL-3.0 | 2026-11-23 |
| DooTask | 5,616 | PHP | AGPL-3.0 | 2026-10-29 |
| Huly（selfhost 仓库） | 3,602 | Shell | EPL-2.0 | 2026-09-29 |

### 2.2 对设计有直接影响的发现

| # | 发现 | 来源与核实程度 | 落到本架构 |
|---|---|---|---|
| 1 | 项目健康度（On track / At risk / Off track）**挂在每次"项目更新"上**，不是独立字段；最新一次更新的健康度显示在项目概览，并向上汇总 | Linear、Plane 官方文档，读到原文 | 第 10 节项目简报：写简报时同时更新 `health` |
| 2 | 权限 = **角色 × 权限方案**；角色按空间/项目授予并由项目管理员维护成员；方案可跨项目复用 | Jira Cloud 官方文档，读到原文 | 简化为"固定权限矩阵（第 8 节）× 项目角色"，不做可配置方案 |
| 3 | 人工任务有三种指派：`assignee`（指定人）、`candidateUsers` / `candidateGroups`（候选人 / 组）；名单在任务激活时求值并定格。**多实例**（并行 / 串行）对集合里每个元素生成一个实例，`completionCondition` 每完成一个实例求值一次，为真即终止其余实例。定时器"不会早触发，但可能晚触发"，分提醒（不改变流程）与升级 / 自动处理（改变流程）两种 | Camunda 8 官方文档（用户任务、多实例、定时器、任务授权页），读到原文 | 关卡评审 = 并行多实例 + 完成条件 all / any，用 `gate_reviewers` 逐人一行实现，提交时定格评审人名单；提醒（逾期 / 积压）只发通知不改状态，不上引擎 |
| 4 | 多人审批的三种口径是**会签**（全部同意）/ **或签**（任一同意）/ **依次审批**；或签"由第一个操作人决定，同意即通过，拒绝则终止"。审批人为空时有兜底规则（自动通过 / 转管理员等）。通用干预操作：转交、前加签 / 后加签 / 并加签、减签、回退、撤回。审批人为空 / 同一人的兜底、超时规则、版本"变更只影响其后新发起的实例" | 飞书审批帮助中心（管理员设计流程、审批人异常流转、转交加减签回退、超时规则、修改规则）、宜搭文档（审批人节点、自动审批规则、超时处理、流程版本），读到原文；钉钉仅见摘要 | 或签语义取"首位表决人决定"；每人一票天然表达会签 / 或签；"依次审批"、转交、加签本期不做（第 19 节）；版本快照不影响已通过的评审记录 |
| 5 | RACI：每项活动/交付物**有且只有一个 Accountable** | 维基百科及多个项目管理站点，读到摘要 | 工作项单一负责人；每个关卡由一种角色承担 A |
| 6 | BPM 生命周期六阶段：识别 → 发现 → 分析 → 重构 → 实施 → 监控 | 教材《Fundamentals of Business Process Management》检索摘要 | 第 5 节七阶段是其落地：收集 = 发现，分析立项 = 识别 + 分析，需求确认与方案设计 = 重构，系统改造与试运行 = 实施，验收上线与运营优化 = 监控与持续改进 |
| 7 | 定期的"自动签到"式提问（如每周计划）取代状态会议 | Basecamp 官方功能页，读到摘要 | 项目简报到期提醒（第 11 节） |
| 8 | 开源项目体量大（Rails / PHP / 多服务），许可证以 AGPL / GPL 为主 | GitHub API 数据 | 不整体引入，自研轻量模块 |

### 2.3 取舍

**借鉴**：角色化的工作入口；健康度随简报更新；模板化立项（阶段 + 必交付物一次生成）；
工作项单一负责人；会签/或签的完成条件；不可变事件流做时间线；逾期与评审积压的主动提醒。

**不做**：自定义字段引擎、可配置工作流状态机、可配置权限方案、甘特图、工时统计、
论坛/Wiki/聊天、组织架构同步、内嵌 BPM 引擎。这些要么与目标无关，要么是上面这些开源项目
上万行代码的主要来源。

### 2.4 未核实与未覆盖

- 未调研：monday.com、ClickUp、Notion、Trello、Wrike、Airflow 类工具，以及国内的钉钉、企业微信、Teambition、TAPD、Worktile。
- 未取到数据：Taiga、Focalboard 的仓库地址已迁移。
- Asana 的四种项目角色未找到官方帮助页，仅见社区指南。
- 钉钉审批的帮助页需登录，企业微信审批只读到接口文档层面的节点类型与状态；两者的超时规则细节未核实。
- 方法论部分只核实了 RACI 与 BPM 生命周期；Stage-Gate、PMBOK、ITIL 4、TOGAF、ISO 9001 未单独核实。
- Workflow Patterns、Temporal、jBPM、Flowable 未深入（Flowable 页面加载失败）。

---

## 3. 设计原则

| # | 原则 | 说明 |
|---|---|---|
| A1 | **PostgreSQL 单一事实源，单事务状态迁移** | 沿用 `collab-architecture.md` D2；关卡提交/表决、阶段推进在同一事务内完成，项目行锁串行化 |
| A2 | **模板驱动，立项即实例化** | 阶段、必交付物、评审规则由"阶段模板"定义；项目创建时一次生成，不必逐项目配置 |
| A3 | **责任唯一** | 每个工作项只有一个负责人；需要多人各自完成的拆成多条（与收集表"会签 = 多方并行"的语义一致，D3） |
| A4 | **两层角色** | 系统角色管系统，项目角色按项目授予；用户岗位角色作为默认值 |
| A5 | **事件流是审计与时间线的唯一来源** | 沿用 D5 / F2；一切写操作追加不可变事件 |
| A6 | **关卡即审批，会签/或签语义明确** | 与收集表已采集的"会签（全部通过）"概念对齐，不另造词 |
| A7 | **按角色组织界面** | 每个角色登录后先看到"待我处理"，而不是项目全貌 |
| A8 | **渐进实时** | 站内通知先轮询，SSE 后置（D6） |
| A9 | **不引入 BPM 引擎、微服务、Redis** | 概念与 BPMN 对齐（便于将来导出/迁移），实现用显式状态表 + Go 事务 |

---

## 4. 角色模型

### 4.1 三层概念

```
系统角色  users.role       admin | member          ——只管系统管理（用户、模板、系统库、兜底）
岗位角色  users.job_role   cto | pm | handler | dev | viewer ——全局岗位
项目角色  project_members.role   pm | handler | dev | viewer ——按项目授予，一人可兼多个

显示名（界面、导出、时间线一律用英文缩写）  cto→CTO  pm→PM  handler→BH 业务经办  dev→TH 科技经办  viewer→PMO 项目管理办公室
```

**显示名与存储代码不是字面对应**：2026-11-25 岗位统一改叫 GM / CTO / PM / 业务经办 / 科技经办，并要求一律用英文缩写；
同日用户要求把 GM 改成 PMO，原"观察者"的显示名随改为 PMO（中文全称：项目管理办公室）。
库里已经存着 `handler / dev / viewer` 这些代码，没有做数据迁移，只换了显示名；对照表在前端 `lib/labels.ts` 与后端
`export.go`、`template.go` 的 `jobRoleLabel`，两处要一起改。PMO 沿用原"观察者"的权限：全局岗位本身不带写权限，
所有人本来就能查看全部项目，所以 PMO 能看全部、不能改；被管理员加进某个项目后仍是只读成员。

**2026-11-26 起 PMO 多了三项岗位职责**（需求承接，见第 21 节）：给新流程做初级分析、指派 PM、对方案做终审。
这三件事是岗位自带的，不需要被加进项目；项目里其余的内容对 PMO 仍然只读。

有效权限 = f(系统角色, 岗位角色, 该用户在本项目的项目角色集合)
```

**CTO 是全局岗位**：所有 `job_role = cto` 的用户自动拥有每一个项目的 CTO 权限，不需要逐个项目添加——
CTO 评审的是全公司的技术方案，本来就跨越所有项目。PM、BH、TH、PMO 则按项目授予。

### 4.2 角色定义

| 角色 | 定位 | 核心职责 | 关键权限 |
|---|---|---|---|
| **PM（项目经理）** | 对项目交付负责（Accountable） | 分析评估、制定计划、拆解任务、推进阶段、提交评审、组织试运行、写简报 | 分配 BH、创建与指派工作项、推进阶段、提交评审、修改流程 |
| **CTO（技术负责人）** | 全局岗位，技术决策与关卡审批 | 立项 / 方案 / 上线准备 / 验收评审；技术风险裁决；必要时代管项目 | 查看全部项目、关卡表决、驳回、分配 TH、取消项目、跳过阶段、修改流程 |
| **BH（业务经办）** | 业务侧执行与确认 | 确认现状与需求、提供材料、执行试运行、反馈问题 | 需求基线 / 试运行结论关卡表决、完成被指派任务、评论、修改流程 |
| **TH（科技经办，可选）** | 承接系统改造任务 | 开发、配置、联调、测试 | 完成被指派任务、评论、修改流程 |
| **PMO（项目管理办公室）** | 需求承接的把关人（21 节） | 新流程的初级分析、指派 PM、终审；查看全部项目与数据大屏 | 初级分析、指派 / 更换 PM 与主负责、终审；其余只读 |
| 系统管理员 | 系统配置与兜底 | 用户与岗位、阶段模板、系统库；评审人缺位时代行；强制流转 | 全部 |

**成员分配按类划分**（`caps.canAssign`）：管理员分配全部——PM、BH、TH、PMO；**PMO 指派 PM**（含指定主负责）；CTO 分配 TH；
PM 分配 BH，**项目被整体交付时被交给的那位 BH 同样能加 BH**（2026-12-14 起，见第 23 节）。

**"修改流程"放开到节点上的人**（`caps.editFlow`）：流程定义是项目的 To-Be 工作副本，节点上的经办人最清楚流程实际
怎么走，所以项目里的 PM、BH、TH 都能改（表单与流程图两个编辑器），管理员与 CTO 照旧；PMO 成员与项目外的人不能改。
它和"计划与推进"（`caps.manage`，管理员 / CTO / PM，以及被整体交付的 BH）是两项独立的能力。入口有三处：项目页头的「修改流程」
（直接打开流程图编辑器）、「流程」标签里的「编辑表单 / 编辑流程图」、后台「流程定义」列表的「编辑」（管理员）。
每次保存都写入时间线（`edited_form` / `edited_chart`），版本快照仍由关卡触发。

**整体交付（2026-12-14 起，第 23 节）**：PM 可以把整个项目交给项目里的一位 BH 管理（`caps.transfer`，CTO 与管理员兜底），随时收回
（`caps.takeBack`，同一批人）。交付写在 `projects.manager_id` 上，`loadCaps` 里解析成 `caps.Manager`——被交付的 BH 在这个项目里
与 PM 同权：改计划与项目信息、提交 / 撤回评审、回退阶段、写承接方案（`caps.manage` 为真）、分配 BH（`canAssign`）；
指派 PM 仍归 PMO、分配 TH 仍归 CTO，BH 也不能把管理转交给别人。PM 自己的权力不受影响。

**"BH 是多人"**：一个流程里每一步的经办部门/人员可能不同。立项时从"流程中出现的经办人员 ∪ 申报人"
按姓名匹配用户，勾选成为项目的 BH 成员；需求基线、试运行结论两个关卡由他们**会签**。

### 4.3 RACI 矩阵（R 负责 · A 问责 · C 咨询 · I 知会）

| 活动 | PM | CTO | BH | 管理员 |
|---|---|---|---|---|
| 分析评估（价值/复杂度/优先级/量化指标） | **A/R** | C | C | — |
| G1 立项决策 | R（提交） | **A** | I | I |
| 指派 PM、组建团队 | R（BH） | R（TH） | — | **A/R**（PM、PMO 及全部） |
| 需求确认（现状核对、痛点、KPI 基线） | **A/R** | C | R | — |
| G2 需求基线 | R（提交） | C | **A**（会签确认） | — |
| 方案设计（To-Be 流程、系统/接口/移动端方案、计划） | **A/R** | C | C | — |
| G3 方案评审 | R（提交） | **A** | C | — |
| 系统改造（任务拆解、开发、联调、测试） | **A** | C | C | — |
| G4 上线准备 | R（提交） | **A** | C | — |
| 试运行（UAT） | **A**（组织） | C | R（执行） | — |
| G5 试运行结论 | R（提交） | C | **A**（会签通过） | — |
| G6 验收与发布 | R（提交） | **A** | I | I |
| 运营监控与周期复盘 | R | I | C（反馈） | — |

**阶段 1「分析立项」内部是一条需求承接的小闭环**（21 节），其中三件事的问责人是 PMO：

| 活动 | PMO | PM | CTO | 管理员 |
|---|---|---|---|---|
| 初级分析（价值 / 复杂度 / 优先级 / 流程是否完整） | **A/R** | — | — | 兜底 |
| 指派 PM（一名或多名，其中一名主负责） | **A/R** | — | — | 兜底 |
| 三条推进线的原因与解决方案 | I | **A/R**（可把一条线交给 BH / TH 负责） | 应邀协助 | — |
| 技术可行性评估（逐个技术点） | I | R（提交） | **A** | 裁决 |
| 终审 | **A/R** | R（按意见整改） | I | 兜底 |

---

## 5. 端到端生命周期

### 5.1 主线

```
收集 ─▶ ①分析立项 ─▶ ②需求确认 ─▶ ③方案设计 ─▶ ④系统改造 ─▶ ⑤试运行 ─▶ ⑥验收上线 ─▶ ⑦运营优化
            │G1           │G2           │G3           │G4          │G5          │G6          │周期复盘(非门禁)
          CTO或签       经办会签       CTO会签       CTO或签      经办会签      CTO会签
```

②–⑥ 就是现有的五个改造阶段（需求确认 / 方案设计 / 系统改造 / 试运行 / 验收），前后各加一段：
前面补"分析立项"（把现有"需求分析 + 指派"并入并升级为 CTO 决策的门），后面补"运营优化"（上线不是终点）。

阶段 1 内部另有一条需求承接的小闭环（21 节）：PMO 初级分析 → 指派 PM → PM 按优先级推进 → CTO 逐个技术点评估技术可行性
→ PMO 终审。终审通过时 G1 才算通过、进入阶段 2；终审退回则回到 PM 推进，重提后另起一轮评估。

### 5.2 默认阶段模板

| 序 | 阶段 | 出口关卡 | 评审人 | 表决 | 必交付物（提交评审前须完成） | 默认任务 |
|---|---|---|---|---|---|---|
| 1 | 分析立项 | G1 立项评审 | CTO | 或签 | 分析报告 | 现状分析、价值/复杂度/优先级、初步方案与收益、指派 PM 与经办 |
| 2 | 需求确认 | G2 需求基线 | 经办 | 会签 | 现状核对记录、需求清单、KPI 基线 | 现状走查、痛点与需求、KPI 基线 |
| 3 | 方案设计 | G3 方案评审 | CTO | 会签 | To-Be 流程（基线版本）、系统改造方案、实施计划 | To-Be 流程设计、接口/数据互通方案、移动端方案、计划与资源 |
| 4 | 系统改造 | G4 上线准备 | CTO | 或签 | 测试报告、上线与回滚方案、培训材料 | 开发/配置、联调、测试、培训 |
| 5 | 试运行 | G5 试运行结论 | 经办 | 会签 | UAT 结果、问题清单（闭环） | UAT 执行、问题跟踪 |
| 6 | 验收上线 | G6 验收 | CTO | 会签 | 验收报告、已发布流程版本 | 验收、发布、复盘 |
| 7 | 运营优化 | — | — | — | 运营指标记录 | 指标跟踪、优化项（可再次立项） |

规则：
- **评审人集合**：CTO 关卡 = 全部 CTO 岗位用户；经办关卡 = 项目内的经办成员；为空时回退系统管理员（流程不会因缺人而卡死）。
- **或签**：首位表决人决定——通过即过、驳回即驳回，其余待决票作废。**会签**：全部通过才过，任一驳回即驳回。
- **驳回**：阶段退回"进行中"，PM 修改后可再次提交（评审轮次 +1），历史轮次全部保留。
- **阶段模板可在后台配置**（`stage_templates` 表；内置的七阶段模板在首次启动时写入）。模板只在**立项时**生效：建项目时把当时的模板快照进 `projects.template`，此后阶段名、评审规则、版本快照时机、完成前置条件一律读项目自己的快照——所以改模板只影响此后新建的项目，已立项的项目不受影响。
- **阶段标识（`key`）不可改，且三个标识带语义**：`design` 的关卡通过时留存 To-Be 基线；`accept` 的关卡通过时留存已发布版本，且通过后才可标记项目完成（没有 `accept` 时取最后一个带关卡的阶段）；`intake` **排在第一位时**这个阶段按需求承接走（21 节），排在别处或不出现时不生效，项目仍按普通关卡走。

### 5.3 状态模型

```
项目状态   active（在途） | on_hold（搁置） | cancelled（已取消） | done（已完成）
阶段状态   pending ─▶ in_progress ─▶ in_review ─▶ approved ─▶ (下一阶段 in_progress)
                 ▲           ▲            │
                 └── skipped ┘ ◀── 驳回 ───┘
评审单     pending ─▶ approved | rejected | withdrawn（PM 撤回）
```

**"待谁处理"（派生字段 `pending_on`）**——界面与通知都靠它：

| 条件 | pending_on |
|---|---|
| 阶段 1 且未指派 PM | `admin`（待指派） |
| 阶段 `in_progress` | `pm` |
| 承接阶段、还没有 PM（模板第一阶段是承接阶段） | `pmo`（待初级分析或指派） |
| 技术可行性评估已通过、等 PMO 终审 | `pmo`（待终审） |
| 阶段 `in_review` | 该关卡的评审角色（`cto` / `handler`） |
| 项目 `on_hold` / `cancelled` / `done` | 空 |

### 5.4 与现有跟进状态的映射（迁移用）

| 现 `follow_status` + `stage` | 新项目状态 + 当前阶段 |
|---|---|
| `analyzing` / `unassigned` | active，阶段 1（未指派 PM 时阶段为 pending） |
| `following` + stage 0–5 | active，阶段 = stage + 1（0 记为 1） |
| `review` | active，阶段 6 `in_review` |
| `done` | done，阶段 6 `approved` |
| `shelved` | on_hold，阶段按原 `stage` 推算 |

---

## 6. 领域模型

```
Process（流程定义，已有）
 ├─ ProcessVersion ── As-Is / To-Be / Published（steps 快照，不可变）
 └─ ProcessProject ── 流程项目（1 流程同时只有 1 个在途项目；运营优化后可再次立项）
     ├─ ProjectMember ── user × role（pm / handler / dev / viewer；CTO 为全局岗位）
     ├─ ProjectStage ─── 7 行（seq 1..7，status，entered/exited，due_date）
     │    └─ GateReview ─ 一轮评审（round，summary，status）
     │         └─ GateReviewer ─ 每位评审人一行（decision，comment）
     ├─ WorkItem ─────── 任务 / 交付物 / 问题 / 风险 / 变更（归属阶段，单一负责人）
     │    ├─ WorkItemLink ── blocks / relates
     │    └─ Comment ───── 评论、@提及
     ├─ Comment(kind=update) ─ 项目简报（周报）
     ├─ Event ────────── 不可变事件流（时间线 / 审计）
     └─ Notification ── 站内通知（幂等键去重）
```

---

## 7. 数据模型（PostgreSQL 增量）

ID 沿用 32 位十六进制 `TEXT`；全部 `CREATE ... IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`，幂等。

```sql
-- 用户：补显示名、部门、岗位角色（系统角色 role 不变）
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS department   TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS job_role     TEXT NOT NULL DEFAULT 'handler';

CREATE TABLE projects (
  id            TEXT PRIMARY KEY,
  process_id    TEXT NOT NULL REFERENCES processes(id),
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',    -- active | on_hold | cancelled | done
  current_stage SMALLINT NOT NULL DEFAULT 1,       -- 1..7
  priority      TEXT NOT NULL DEFAULT 'medium',    -- high | medium | low
  value         TEXT NOT NULL DEFAULT '',          -- 改造价值:高/中/低
  complexity    TEXT NOT NULL DEFAULT '',          -- 复杂度:高/中/低
  analysis      JSONB NOT NULL DEFAULT '{}',       -- 分析报告(原 processes.analysis 迁入并扩展)
  health        TEXT NOT NULL DEFAULT 'on_track',  -- on_track | at_risk | off_track(PM 简报时评估)
  due_date      DATE,
  started_at    TIMESTAMPTZ,                       -- 指派 PM 的时间
  completed_at  TIMESTAMPTZ,
  version       INTEGER NOT NULL DEFAULT 1,
  created_by    TEXT NOT NULL,                     -- 提交人;展示时按它实时解析当前显示名,解析不出(存量)才退回申报人文字
  created_at    TIMESTAMPTZ NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL
);
-- 一个流程同时只有一个在途项目
CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_active ON projects (process_id)
  WHERE status IN ('active', 'on_hold');

CREATE TABLE project_stages (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  seq        SMALLINT NOT NULL,                    -- 1..7
  status     TEXT NOT NULL DEFAULT 'pending',      -- pending | in_progress | in_review | approved | skipped
  entered_at TIMESTAMPTZ,
  exited_at  TIMESTAMPTZ,
  due_date   DATE,
  UNIQUE (project_id, seq)
);

CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL,                        -- pm | handler | dev | viewer（CTO 是全局岗位，不在此表）
  added_by   TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, user_id, role)
);

CREATE TABLE gate_reviews (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  stage_seq    SMALLINT NOT NULL,
  round        SMALLINT NOT NULL DEFAULT 1,        -- 第几轮提交
  status       TEXT NOT NULL,                      -- pending | approved | rejected | withdrawn
  summary      TEXT NOT NULL DEFAULT '',           -- PM 提交说明
  submitted_by TEXT NOT NULL,
  submitted_at TIMESTAMPTZ NOT NULL,
  decided_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_reviews_pending ON gate_reviews (project_id, stage_seq, round DESC);

CREATE TABLE gate_reviewers (
  review_id  TEXT NOT NULL REFERENCES gate_reviews(id),
  user_id    TEXT NOT NULL REFERENCES users(id),
  role       TEXT NOT NULL,                        -- 以何角色评审
  decision   TEXT NOT NULL DEFAULT 'pending',      -- pending | approve | reject
  comment    TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ,
  PRIMARY KEY (review_id, user_id)
);

CREATE TABLE work_items (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id),
  stage_seq   SMALLINT,
  type        TEXT NOT NULL DEFAULT 'task',        -- task | deliverable | issue | risk | change
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'todo',        -- todo | in_progress | blocked | in_review | done | cancelled
  priority    TEXT NOT NULL DEFAULT 'medium',
  assignee_id TEXT REFERENCES users(id),           -- 单一负责人
  parent_id   TEXT REFERENCES work_items(id),      -- 子任务
  due_date    DATE,
  block_reason TEXT NOT NULL DEFAULT '',           -- 转 blocked 时必填
  labels      JSONB NOT NULL DEFAULT '[]',
  checklist   JSONB NOT NULL DEFAULT '[]',         -- [{id,text,done}]
  required    BOOLEAN NOT NULL DEFAULT false,      -- 阶段必交付物(计入关卡准入)
  done_at     TIMESTAMPTZ,
  sort_key    BIGINT NOT NULL DEFAULT 0,
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_items_project ON work_items (project_id, stage_seq, status);
CREATE INDEX IF NOT EXISTS idx_items_assignee ON work_items (assignee_id, status);

CREATE TABLE work_item_links (
  from_id TEXT NOT NULL REFERENCES work_items(id),
  to_id   TEXT NOT NULL REFERENCES work_items(id),
  kind    TEXT NOT NULL,                           -- blocks | relates
  PRIMARY KEY (from_id, to_id, kind)
);

CREATE TABLE comments (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  item_id    TEXT REFERENCES work_items(id),       -- 空 = 项目级
  review_id  TEXT REFERENCES gate_reviews(id),     -- 评审意见
  kind       TEXT NOT NULL DEFAULT 'comment',      -- comment | update(项目简报)
  body       TEXT NOT NULL,
  structured JSONB NOT NULL DEFAULT '{}',          -- 简报:{progress,note};旧简报是四栏:{progress,next,risks,help}
  mentions   JSONB NOT NULL DEFAULT '[]',          -- 被提及的 user_id
  author_id  TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_project ON comments (project_id, created_at DESC);

CREATE TABLE process_versions (
  id         TEXT PRIMARY KEY,
  process_id TEXT NOT NULL REFERENCES processes(id),
  project_id TEXT REFERENCES projects(id),
  version    INTEGER NOT NULL,
  kind       TEXT NOT NULL,                        -- as_is | to_be | published
  steps      JSONB NOT NULL,
  metrics    JSONB NOT NULL DEFAULT '{}',          -- 第 15 节的流程改善指标,存快照时刻的值
  note       TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (process_id, version)
);
-- 快照时机由关卡引擎自动触发:建项目时 as_is;G3 通过时 to_be;G6 通过时 published。
-- processes.steps 始终是"当前工作副本"(To-Be 草稿),现有表单/流程图编辑器照常编辑它。

-- 统一事件流（followup_events 的升级版，旧表数据迁入）
CREATE TABLE events (
  id         BIGSERIAL PRIMARY KEY,
  source_id  TEXT UNIQUE,                          -- 迁入的旧事件 ID(幂等,防重复导入)
  project_id TEXT NOT NULL,
  scope      TEXT NOT NULL DEFAULT 'project',      -- project | stage | review | item | member | process
  target_id  TEXT NOT NULL DEFAULT '',
  actor_id   TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_project ON events (project_id, id DESC);

CREATE TABLE notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  kind       TEXT NOT NULL,
  project_id TEXT,
  item_id    TEXT,
  review_id  TEXT,
  title      TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,                        -- 幂等:如 overdue:{item}:{date}
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, read_at, created_at DESC);

-- P3:阶段模板(后台可改)与项目上的模板快照(立项时写入,见 5.2)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS template JSONB NOT NULL DEFAULT '[]';
CREATE TABLE stage_templates (
  seq           SMALLINT PRIMARY KEY,
  key           TEXT NOT NULL UNIQUE,              -- 阶段标识,不可改;design / accept 带语义
  name          TEXT NOT NULL,
  gate          TEXT NOT NULL DEFAULT '',          -- 空 = 无门禁
  reviewer_role TEXT NOT NULL DEFAULT '',          -- cto | handler
  mode          TEXT NOT NULL DEFAULT '',          -- all = 会签;any = 或签
  required      JSONB NOT NULL DEFAULT '[]',       -- 必交付物
  tasks         JSONB NOT NULL DEFAULT '[]',       -- 默认任务
  updated_at    TIMESTAMPTZ NOT NULL
);

-- P3:外部通知渠道与投递记录(见第 11 节)
CREATE TABLE notify_channels (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL,                      -- wecom | dingtalk | feishu | email
  webhook      TEXT NOT NULL DEFAULT '',           -- 机器人地址(本身即凭据)
  secret       TEXT NOT NULL DEFAULT '',           -- 加签 / 签名校验密钥
  smtp_host    TEXT NOT NULL DEFAULT '',
  smtp_port    INTEGER  NOT NULL DEFAULT 465,
  smtp_user    TEXT NOT NULL DEFAULT '',
  smtp_pass    TEXT NOT NULL DEFAULT '',
  smtp_from    TEXT NOT NULL DEFAULT '',
  recipients   TEXT NOT NULL DEFAULT '',           -- 收件邮箱,逗号分隔
  kinds        JSONB   NOT NULL DEFAULT '[]',      -- 转发的通知类型;空 = 默认集合
  enabled      BOOLEAN NOT NULL DEFAULT true,
  kinds_since  TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01',  -- 当前转发范围的生效时间
  last_error   TEXT NOT NULL DEFAULT '',
  last_sent_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL
);
CREATE TABLE notify_deliveries (                   -- 每个渠道对一条逻辑通知只处理一次
  channel_id      TEXT NOT NULL REFERENCES notify_channels(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL,
  project_id      TEXT NOT NULL DEFAULT '',
  title           TEXT NOT NULL,
  day             TEXT NOT NULL DEFAULT '',        -- 按天重复的提醒带日期
  sent_at         TIMESTAMPTZ,                     -- 发送时间;NULL = 未发出
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,                     -- 下次重试时间;未发出且为空 = 已放弃
  last_error      TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (channel_id, kind, project_id, title, day)
);

-- 需求承接(见第 21 节)。projects 加五列:
--   lead_pm_id 主负责 PM | triage_done_at / triage_by 初级分析 | final_status / final_review_id 等终审 | cto_support CTO 协助现状(JSON)
--   intake_passed_at 终审通过、承接完成的时间(为空 = 没走完过承接,见 21.8)
CREATE TABLE intake_reviews (                    -- 流程是否完整、补充说明(每个项目一行)
  project_id        TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  completeness      TEXT NOT NULL DEFAULT '',   -- complete | gaps
  completeness_note TEXT NOT NULL DEFAULT '',
  summary           TEXT NOT NULL DEFAULT '',   -- 补充说明的换行拼接(可选;2026-12-14 起不再是必填的整体方案,旧数据即原文)
  summary_items     JSONB NOT NULL DEFAULT '[]',-- 补充说明按条写的条目(选填;2026-12-14);旧数据只有整段 summary
  updated_by        TEXT NOT NULL DEFAULT '',
  updated_at        TIMESTAMPTZ NOT NULL
);
CREATE TABLE intake_lines (                      -- 三条推进线:原因、解决方案、负责人
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_key   TEXT NOT NULL,                      -- offline | interop | mobile
  reason     TEXT NOT NULL DEFAULT '',
  solution   TEXT NOT NULL DEFAULT '',
  owner_id   TEXT NOT NULL DEFAULT '',           -- 负责人(项目成员)
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, line_key)
);
CREATE TABLE intake_node_plans (                 -- 逐节点的承接数据(2026-11-29 起以 reason/plan/impl/assignee 为主)
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_key   TEXT NOT NULL,
  node_key   TEXT NOT NULL,                      -- 自动诊断给出的节点标识
  status     TEXT NOT NULL DEFAULT 'pending',    -- pending | planned | na(2026-11-29 精简后不再写新值,保留存量)
  note       TEXT NOT NULL DEFAULT '',
  reason     TEXT NOT NULL DEFAULT '',           -- 这个节点为什么是线下 / 不支持移动端(2026-11-29 v2)
  plan       TEXT NOT NULL DEFAULT '',           -- 这个节点怎么线上化(一句话;2026-12-14 起,每个问题节点必填)
  impl       TEXT NOT NULL DEFAULT '',           -- hq 总行实施 | branch 分行实施;节点属性,同一 node_key 跨线只算一份(2026-11-29 v2)
  assignee_id TEXT NOT NULL DEFAULT '',          -- 原因交给了谁(项目里的 BH;空 = PM 自己写)(2026-11-29 v2)
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (project_id, line_key, node_key)
);
CREATE TABLE intake_points (                     -- 送 CTO 评估的技术点
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  line_key   TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  sort_key   BIGINT NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE intake_assessments (                -- 每一轮评审、每位评审人对每个技术点的结论;历史全部保留
  review_id  TEXT NOT NULL REFERENCES gate_reviews(id) ON DELETE CASCADE,
  point_id   TEXT NOT NULL REFERENCES intake_points(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  verdict    TEXT NOT NULL,                      -- feasible | conditional | infeasible
  note       TEXT NOT NULL DEFAULT '',           -- 附条件的条件,或不可行时的替代方案
  decided_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (review_id, point_id, user_id)
);
CREATE TABLE intake_node_analyses (              -- CTO 的逐节点结论(2026-11-29 v2):不互通给衔接结论、分行实施给可行性结论
  review_id  TEXT NOT NULL REFERENCES gate_reviews(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,                      -- interop | branch
  node_key   TEXT NOT NULL,                      -- 自动诊断给出的节点标识
  user_id    TEXT NOT NULL,
  conclusion TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (review_id, kind, node_key, user_id)
);
CREATE TABLE intake_finals (                     -- PMO 历次终审结论
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  review_id  TEXT NOT NULL DEFAULT '',           -- 终审对象:哪一轮技术可行性评估
  round      SMALLINT NOT NULL DEFAULT 0,
  decision   TEXT NOT NULL,                      -- passed | passed_with_notes | returned
  note       TEXT NOT NULL DEFAULT '',
  decided_by TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ NOT NULL
);
```

-- 收集表的服务端草稿(每个账号一份;浏览器本机另有一份,两边谁新用谁,见 README「自动保存草稿」)
CREATE TABLE process_drafts (
  user_key   TEXT PRIMARY KEY,                   -- users.id;环境变量引导的管理员没有用户行,记 env-admin
  value      JSONB NOT NULL,                     -- 表单内容原样(填到一半的内容不走正式流程的校验)
  updated_at TIMESTAMPTZ NOT NULL
);

**判断节点（2026-12-11 增量，仍存 `processes.steps` 与版本快照的 JSONB 里，不建新表）**：步骤数组支持 `kind:"decision"` 的判断节点（缺省或 `kind:"step"` 仍为普通步骤，存量数据原样兼容）。判断节点只有问题（`name`）与 `options`（2–8 个「情况」，每个有 `id`、节点内不重复的 `label`、`steps`——该情况下改走的普通步骤数组，可为空 = 直接走主线）。校验规则（服务端为准，收集表做镜像）：分支内只能是普通步骤（线上/线下属性照旧完整校验），不允许会签、前置依赖与嵌套判断；判断节点不能是第一步；含判断节点的流程要求全部 id（步骤、情况）全局唯一；分支内步骤计入步骤总数上限（200，单个情况至多 50 步）。指标与承接诊断同一口径：判断节点本身计一步（没有办理方式），各情况的分支步骤按并集计入；分支步骤的诊断标识为 `b:<判断节点的标识>:<分支内标识>`（规则同主步骤的 `m:` 键），所在情况记在节点的 `path` 上。

**整体交付（2026-12-14 增量，仍是一列，不建新表）**：`projects` 加 `manager_id TEXT NOT NULL DEFAULT ''`——被 PM 整体交给管理的 BH
（须是项目里现役 BH），空 = 没有交付。有效能力的解析在 `loadCaps`（`backend/perms.go`）：`manager_id` 指向谁，谁就在这个项目里
多一项 `caps.Manager`，与 PM 同权；交付状态随成员移出自动作废（见 23 节）。

**逐节点线上化方案（2026-12-14 增量，同日晚些时候由「按条填写」修订为按节点写）**：`intake_node_plans` 加 `plan TEXT NOT NULL DEFAULT ''`
（每个问题节点一句「这个节点怎么线上化」，与 reason / impl 同表按 node_key 存，必填）；`intake_reviews` 加 `summary_items JSONB`
（原「整体线上化方案按条写」的条目，降级为选填的「补充说明」），存量数据不动——只有整段 `summary` 的旧行照旧保留为补充说明。
读取时 `intakeRow.items()`（`backend/intake_store.go`）归一：条目去掉空条后优先；没有条目时退回旧版整段 `summary`（按一条算）；
两者都没有为空。视图与导出里的 `summary` 恒等于条目的换行拼接，两个口径不会不一致。节点方案经 `GET /api/projects/{id}/intake`
的 `lines[].nodes[].plan`（`NodeView.plan`）读出，写入走 `PUT /api/projects/{id}/intake/solution` 的 `nodes[].plan`，
缺项判断见 21.4 规则 ③ 与 21.7 的 2026-12-14 记录。

**明确不建的东西**：自定义字段引擎、可配置工作流状态机、组织架构表、附件表（P3 再评估）。

### 7.1 存量迁移

1. 每条 `processes` 按 5.4 的映射生成 1 个 `projects` + 7 行 `project_stages`；`analysis/value/complexity/due_date` 迁入。
2. 原 `assignee_id` → `project_members(role='pm')`；管理员建号时补 `job_role`（存量默认 `handler`，由管理员批量改一次）。
3. `followup_events` 全量写入 `events`（`scope='process'`），旧表保留只读一个版本后删除。
4. `processes.steps` 当前内容存为 `process_versions(kind='as_is', version=1)`。
   注意：存量流程若已被原地编辑过（存在 `edited_*` 事件），这份"As-Is"可能已含改动，迁移时在 `note` 标注。
5. `processes` 上的跟进列停止写入，保留两个版本后删除；`follow_status` 等对外字段由项目数据派生，前端类型同步调整。
6. 启动时自动为"还没有项目"的流程补建项目（幂等）；旧的 `analyze / assign / status / stage` 接口随旧看板下线，由项目接口取代。

---

## 8. 权限矩阵（服务端逐请求校验，前端只做显隐）

| 动作 | PM | CTO | BH | TH | PMO | 管理员 |
|---|---|---|---|---|---|---|
| 查看项目、阶段、工作项、时间线 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| 查看项目（非成员，已登录） | ✓（默认透明，见待决策 4） | | | | | ✓ |
| 指派 / 更换 PM、指定主负责、增删 PMO | — | — | — | — | ✓（PM） | ✓ |
| 分配 BH | ✓（被交付的 BH 同，23 节） | — | — | — | — | ✓ |
| 分配 TH | — | ✓ | — | — | — | ✓ |
| 整体交付给一位 BH / 收回管理（23 节） | ✓ | ✓ | — | — | — | ✓ |
| 修改优先级、截止日、健康度、简报 | ✓ | ✓ | — | — | — | ✓ |
| 推进阶段、提交评审、撤回评审 | ✓ | ✓ | — | — | — | ✓ |
| 关卡表决（通过 / 驳回） | — | ✓（CTO 关卡） | ✓（BH 关卡） | — | — | ✓ |
| 搁置 / 恢复 | ✓ | ✓ | — | — | — | ✓ |
| 取消项目 | — | ✓ | — | — | — | ✓ |
| 创建 / 编辑 / 指派工作项 | ✓ | ✓ | 自己创建的 | 自己创建的 | — | ✓ |
| 完成被指派的工作项 | ✓ | ✓ | ✓ | ✓ | — | ✓ |
| 评论、@提及 | ✓ | ✓ | ✓ | ✓ | — | ✓ |
| 修改流程定义（To-Be 工作副本：表单与流程图） | ✓ | ✓ | ✓ | ✓ | ✓（2026-12-17 放开） | ✓ |

**数据可见性（2026-12-17 用户要求；此前有岗位的人登录后能看到全部项目，被当成数据泄露）**：管理员、PMO 岗位、CTO 岗位看全部；
PM / BH / TH 只看自己是成员的项目与自己提交的需求；无岗位的纯提交人只看自己提交的。实现分三层（`backend/visibility.go`）：
① 列表与导出按 `visibleProjectCond` 过滤（`/api/projects`、`/api/projects/export.csv` 含按 ids 导出、`/api/processes`、`/api/admin/processes`）；
② `guardVisibility` 挂在路由入口（`newMux` 最外层），按项目或流程定义的**任何读写**不在可见范围内一律 404「项目不存在」（不暴露存在性；
固定路径 `/api/projects/export.csv` 除外）；
③ 监控大屏与进度总览是全局视图，`/api/overview` 对非全局角色 403，前端导航与页面同步拦截（`frontend/lib/shell-nav.ts` 的 `seesAllProjects`）。
各处理器里原有的 caps 校验照旧管「能做什么」；被移出项目后可见性与权限一起收回。端到端用例 `TestProjectVisibility`。

| 需求承接（21 节）：初级分析 | — | — | — | — | ✓（指派第一位 PM 前） | ✓ |
| 需求承接：三条推进线的原因 / 方案 / 节点状态 | ✓ | ✓ | 仅自己负责的那条 | 仅自己负责的那条 | — | ✓ |
| 需求承接：更换推进线负责人、申请 CTO 协助 | ✓ | ✓ | — | — | — | ✓ |
| 需求承接：响应 CTO 协助（加入） | — | ✓ | — | — | — | ✓ |
| 需求承接：技术点逐项评估并表决 | 提交 | ✓ | — | — | — | 裁决 |
| 需求承接：终审（通过 / 有保留通过 / 退回整改） | — | — | — | — | ✓ | ✓ |

口径与现状一致：**登录即可读**；写权限按上表；每个处理函数开头统一调用 `requireProject(sd, action, projectID)`，拒绝返回 403。
**被整体交付的 BH**（`caps.Manager`，23 节）在其被交付的项目里按 PM 口径套用上表：「推进阶段、提交评审、撤回评审」「修改优先级、
截止日、健康度、简报」「需求承接」的整体字段与方案各行都对 TA 放开（`caps.manage`）；分配 BH 同样放开，指派 PM 与分配 TH 不放。

---

## 9. 关卡引擎

### 9.1 规则

1. 进入阶段 N 的条件：阶段 N-1 为 `approved`（N=1 无条件，但未指派 PM 时保持 `pending`）。
2. 提交评审（PM）：校验该阶段所有 `required` 工作项已 `done`，否则返回缺失清单。
3. 提交即生成评审单：`gate_reviews(round+1)` + 按"阶段模板的评审角色 × 表决规则"为每位评审人生成 `gate_reviewers`。
4. 表决：评审人只能投一次（主键 `(review_id, user_id)` 天然幂等）。
   - 或签：首个 `approve` → 评审单 `approved`，其余票作废；
   - 会签：全部 `approve` → `approved`；任一 `reject` → 立即 `rejected`。
5. `approved` → 阶段 `approved`、写 `exited_at`，**同事务自动进入下一阶段**并写事件、通知全体成员。
6. `rejected` → 阶段回到 `in_progress`，驳回意见进入时间线并通知 PM。
7. 阶段 7 无门禁；项目 `done` 由 PM 在复盘后手动关闭，或保持 `active` 持续运营。
8. 版本快照随关卡自动发生：建项目时存 As-Is；G3 通过时存 To-Be 基线；G6 通过时存已发布版。
9. 回退：PM / CTO / 管理员可把项目退回到任一已通过的阶段重做（须填原因），其后的阶段重置为待开始，已通过的评审记录保留。
   跳过：CTO / 管理员可把某阶段标记为跳过并继续（须填原因），用于流程很轻、不需要完整评审的小改造。
10. **承接阶段的评审是技术可行性评估**（21 节），复用同一张评审单，差别有三：提交的准入条件换成"承接方案齐备"（模板里的必交付物在提交时一并记为完成）；
    表决时对每个技术点给结论，全部有了结论才能通过；通过后阶段**不立即前进**——`final_status = 'pending'` 等 PMO 终审，
    这期间阶段状态在数据上仍是 `in_review`（方案继续锁定），终审通过才走第 5 条的自动进入下一阶段。

### 9.2 并发

所有项目级写操作走同一事务骨架（沿用 `collab-architecture.md` 4.2 的思路）：

```
BEGIN
  SELECT * FROM projects WHERE id=$1 FOR UPDATE          -- 项目行锁,串行化同一项目的动作
  校验调用者权限 + 当前阶段/评审单状态合法性
  写业务行 + INSERT events + INSERT notifications(幂等键)
  UPDATE projects SET version = version + 1
COMMIT
```

两名 CTO 同时表决同一会签关卡：行锁串行化，后者看到最新票数后判定，不会重复触发"通过"事件。
PM 提交与 CTO 表决同时到达：按锁先后决定先后，结果确定且可由事件流还原。

---

## 10. 工作项、评论与简报

- **类型**：`task` 任务、`deliverable` 交付物、`issue` 问题、`risk` 风险、`change` 变更。
  五类共用一张表与同一套状态，用类型和标签区分——不按类型拆表（避免过度建模）。
- **状态**：`todo → in_progress → in_review → done`，任一在途态可转 `blocked`（须填阻塞原因）或 `cancelled`。
- **单一负责人**；需要多人各自完成时由 PM 一键"按成员拆分"生成 N 条。
- **依赖**：`blocks` 关系用于时间线视图与"被阻塞"提示，不做强校验（可先完成被阻塞项，仅提示）。
- **必交付物**：模板生成的 `deliverable` 且 `required=true`，是关卡准入条件（9.1 第 2 条）。
- **评论**：项目级、工作项级、评审级三处；正文解析 `@显示名` 生成 `mentions` 并发通知。
- **项目简报**（`comments.kind='update'`）：PM 定期填写本期进展（必填）+ 备注（选填，可写下期计划、风险与阻塞、需要的支持），
  同时更新 `health`。2026-11-29 由固定四栏精简为两段；旧的下期计划 / 风险与阻塞 / 需要的支持接口仍接受，
  存量简报在展示与导出时拼进「备注」。CTO 在组合视图按健康度扫一眼就知道哪些项目要介入。

---

## 11. 通知与调度

**触发规则**

| 事件 | 接收人 | 时机 |
|---|---|---|
| 提交评审 | 本轮评审人 | 即时 |
| 评审通过 / 驳回 | PM、全体成员 | 即时 |
| 指派或更换 PM | 新 PM、CTO | 即时 |
| 加入项目 | 新成员 | 即时 |
| 工作项指派 / 改期 | 负责人 | 即时 |
| @提及、被评论 | 被提及人、工作项负责人 | 即时 |
| 进入新阶段 | 全体成员 | 即时 |
| 工作项逾期、阶段逾期 | 负责人 / PM（阶段逾期抄送 CTO） | 每日一次 |
| 评审等待超过 N 天 | 评审人，抄送管理员 | 每日一次 |
| 简报到期未写 | PM | 每周一次 |

**实现**：单进程 `scheduler.go`，每分钟一次 tick，扫描到期/逾期/评审积压，写 `notifications`（`dedupe_key` 保证不重复）。
站内通知前端轮询（30s，沿用大屏的做法）。

**外部通知渠道**（`channels.go`、`channels_delivery.go`，P3）：管理员在后台配置渠道（企业微信 / 钉钉 / 飞书群机器人、SMTP 邮件），
每种渠道实现同一个 `notifier` 接口（`Send(ctx, lines)`），接入新渠道只需实现它并在 `notifierFor` 登记。

- **不在业务事务里做网络调用**：站内通知照常写 `notifications`；后台任务每 15 秒把各启用渠道此刻该转发的通知发出去。外部服务不可用不影响业务写入。
- **一条逻辑通知只发一次**：同一件事会给每个相关的人各写一条站内通知，转发时按（类型、项目、标题）归并，群里只出现一行；`notify_deliveries` 的主键挡住重复投递。
- **不回放历史**：新建渠道、或修改转发范围之后，只转发此后新产生的通知（取渠道创建时间与范围生效时间中较晚者）。
- **失败重试**：发送失败记下错误，按 1 分钟 → 5 分钟 → 15 分钟 → 1 小时 → 3 小时退避，第 6 次失败后放弃并留在投递记录里；渠道卡片显示最近一次错误，可随时发测试消息。
- **默认转发范围**：新流程提交、评审提交 / 通过 / 驳回 / 积压、逾期、阶段回退 / 跳过、项目状态变更。任务指派、@提及、评论这类个人向的通知默认不进群，可在渠道里勾选。
- **按天重复的提醒**（逾期 / 评审积压 / 简报到期）在外部渠道同样每天只提醒一次。
- **凭据**：Webhook 地址（key / token 就在里面）、签名密钥、邮箱口令存在 `notify_channels`；接口只返回脱敏值，修改时传回脱敏值或留空都表示"不改"。
- 消息以「ReForge 流程再造」开头（机器人用关键词校验时把关键词设为它即可）；设置了 `FLOW_PUBLIC_URL` 时末尾附工作台链接。
多实例部署时用 PostgreSQL 咨询锁保证只有一个调度器生效。

---

## 12. API（增量，均走既有 `/api` 前缀与会话鉴权）

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/projects` | 登录 | `view=mine` 只看自己参与；`pending=cto\|handler\|pm\|pmo\|admin` 按"待谁处理"筛选；`status`、`q` 按状态与名称筛选 |
| GET | `/api/projects/{id}` | 登录 | 项目 + 阶段 + 成员 + 当前评审 + 工作项统计 + 改善指标 + 经办候选 + 我的能力 |
| PATCH | `/api/projects/{id}` | PM / CTO / 管理员 | 优先级、改造价值、复杂度、目标完成日、分析报告 |
| POST | `/api/projects/{id}/status` | 见下 | `{status, note}`：搁置 / 恢复 / 完成（PM / CTO / 管理员）、取消（CTO / 管理员，须填原因，待决评审一并作废） |
| PUT | `/api/projects/{id}/members` | 见第 8 节 | `{userId, role, action, lead?}`；管理员分配全部，PMO 指派 PM（`lead: true` 指定主负责），CTO 分配 TH（`dev`），PM（与被交付的 BH，23 节）分配 BH（`handler`）；第一位 PM 到岗时阶段 1 启动；移出被交付的 BH 时交付随之作废（`member_removed` 带 `manager: true`） |
| POST | `/api/projects/{id}/manager` | PM / CTO / 管理员（23 节） | `{userId}` 把整个项目交给一位 BH 管理，空串 = 收回。只能交给项目里现役的 BH（400「只能交给这个项目里的 BH」）；重复交给同一人是空操作；收回没交付过的 400；项目已结束 400；无权 403 |
| PATCH | `/api/auth/profile` | 登录 | `{displayName?, department?}` 改自己的显示名与部门；岗位与系统角色仍由管理员维护 |
| POST | `/api/auth/password` | 登录 | `{oldPassword, newPassword}` 改自己的密码，改完吊销该账号的其他会话。管理员建号的账号首次登录必须先走这里，此前除身份、改资料、改密码、注销外的接口一律 403 `PASSWORD_CHANGE_REQUIRED` |
| POST | `/api/projects/{id}/stages/{seq}/enter` | PM / CTO / 管理员 | 回退到某阶段（须填原因），其后阶段重置 |
| POST | `/api/projects/{id}/stages/{seq}/skip` | CTO / 管理员 | 跳过当前阶段（须填原因） |
| GET | `/api/projects/{id}/reviews` | 登录 | 历次评审轮次（新到旧，含每人一票） |
| POST | `/api/projects/{id}/reviews` | PM / CTO / 管理员 | `{summary, wantCto?}` 提交当前阶段评审；承接阶段 `wantCto` 表示 PM 主动要求 CTO 评估（缺省 false），无不互通且无分行实施节点且未要求时**跳过 CTO**——不起评审，直接置等终审（响应 `{"skipped": true}`） |
| POST | `/api/reviews/{id}/decide` | 本轮评审人（或补票、管理员裁决） | `{decision: approve\|reject, comment, nodeAnalyses?, points?}`，驳回必须填意见；`nodeAnalyses` 是承接阶段对节点的结论 `[{kind: interop\|branch, nodeKey, conclusion}]`，通过前每个不互通节点与分行实施节点都要有这位评审人的结论；`points` 是存量技术点的结论，仅对评审开始时已有技术点的存量轮次保留 |
| POST | `/api/reviews/{id}/withdraw` | PM / CTO / 管理员 | 撤回待决评审（跳过 CTO 的提交没有评审单，不适用） |
| GET | `/api/projects/{id}/intake` | 登录 | 需求承接的完整视图（21 节）：环节、诊断、逐节点的原因 / 线上化方案（`plan`）/ 实施方式 / 交由、补充说明、最近一轮的逐节点结论、技术点（存量）与终审记录、缺项、我的能力 |
| PUT | `/api/projects/{id}/intake/triage` | PMO / 管理员 | `{value, complexity, priority, dueDate, conclusion, completeness, completenessNote, done}` 初级分析；`done` 要求必填项齐备 |
| PUT | `/api/projects/{id}/intake/solution` | PM / CTO / 管理员；推进线负责人可改自己那条的节点；被交由的经办只能改自己节点的原因（`plan` / `impl` 归 PM） | `{completeness?, completenessNote?, summary?, summaryItems?, nodes:[{key, line, reason?, plan?, impl?, assigneeId?}], lines?}` 按节点粒度写（`impl: hq\|branch`；`plan` 是「这个节点怎么线上化」的一句话——去首尾空白、限长同 `reason`、每个问题节点必填；交由对象须为项目成员，同一节点一笔请求只出现一次）；补充说明选填（2026-12-14 起，原必填的整体方案降级）：`summaryItems` 是条目数组，逐条去首尾空白后丢弃空条、一次最多 30 条（超出 400），与旧版整段 `summary` 同给时以条目为准，落库成对写——条目整体覆盖 `summary_items`、`summary` 同步为换行拼接，只写旧版整段时条目清空；旧 `lines` 数组（线级原因 / 方案 / 负责人）仍接受供存量兼容、不再必填；`status` 不再写新值；只能在 PM 推进时改 |
| POST | `/api/projects/{id}/intake/points`、PATCH / DELETE `/api/intake/points/{id}` | 同上 | 技术点的增、改（`{title?, line?, note?}`）、删；机制已退场，仅为存量轮次保留 |
| PUT | `/api/reviews/{id}/assessment` | 本轮评审人 | `{nodeAnalyses?, points?}` 存逐节点结论（与存量技术点结论）草稿（可以先存一部分） |
| POST | `/api/projects/{id}/intake/cto-support` | 见请求体 | `{action: request\|withdraw\|join\|release, note?}`：申请（PM 等，须写事项）/ 撤回 / 加入（CTO）/ 结束 |
| POST | `/api/projects/{id}/intake/final` | PMO / 管理员 | `{decision: passed\|passed_with_notes\|returned, note}` 终审；后两种必须写意见 |
| GET | `/api/reviews/pending` | 登录 | 我还能表决的待决评审 |
| GET / POST | `/api/projects/{id}/items` | 见第 8 节 | 工作项（父子结构 + 关系）/ 创建 |
| PATCH / DELETE | `/api/items/{id}` | 见第 8 节 | 改字段与状态（带 `version` 做乐观并发）/ 删除（必交付物不可删） |
| POST / DELETE | `/api/items/{id}/links` | 项目成员 | `{toId, kind: blocks\|relates}` / `?toId=&kind=` |
| POST | `/api/items/{id}/split` | PM / CTO / 管理员 | `{userIds}` 按成员拆分，原条目成为汇总父项 |
| GET | `/api/me/items` | 登录 | 我的未完成任务 |
| GET / PUT / DELETE | `/api/me/process-draft` | 登录 | 收集表的服务端草稿：取（没有时 `value` 为 null）/ 整份覆盖 `{value}`（只查最外层形状，步骤最多 300）/ 删。新流程 `POST /api/processes` 成功后服务端自动删掉提交人的草稿 |
| GET / POST | `/api/projects/{id}/comments` | 项目成员 | 评论与简报列表 / 发评论（解析 @提及） |
| POST | `/api/projects/{id}/updates` | PM / CTO / 管理员 | 简报：`{progress, note, health}`（旧字段 `next/risks/help` 仍接受，向后兼容） |
| GET | `/api/projects/{id}/versions`、`…/versions/{version}` | 登录 | 版本列表（含改善指标）/ 某版本完整步骤 |
| GET | `/api/projects/{id}/compare` | 登录 | As-Is 版本与当前工作副本的指标 |
| GET | `/api/projects/{id}/events` | 登录 | 时间线（最近 300 条） |
| GET | `/api/notifications`、POST `/api/notifications/read` | 登录 | 我的通知（`unread=1`）/ 标记已读 |
| GET | `/api/users` | 登录 | 用户目录（指派、选成员用；不含系统角色与口令） |
| PATCH | `/api/admin/users/{id}` | 管理员 | 显示名 / 部门 / 岗位 |
| PUT | `/api/admin/processes/{id}` | 项目成员（PM / BH / TH）/ CTO / 管理员 | 修改当前流程定义（To-Be 工作副本）；`?via=chart` 记为改流程图，否则记为改表单。还没挂到项目上的流程只有 CTO / 管理员能改 |
| GET / PUT | `/api/admin/stage-templates` | 管理员 | 当前阶段模板 / 整体替换 `{templates:[{key,name,gate,reviewerRole,mode,required,tasks}]}`；`?builtin=1` 取内置模板 |
| GET / POST | `/api/admin/notify-channels` | 管理员 | 外部通知渠道列表（凭据脱敏，附可转发的通知类型目录）/ 新建 |
| PATCH / DELETE | `/api/admin/notify-channels/{id}` | 管理员 | 修改（没传的字段不变）/ 删除（投递记录一并删除） |
| POST | `/api/admin/notify-channels/{id}/test` | 管理员 | 发一条测试消息，同步返回结果 |
| GET / POST | `/api/projects/export.csv` | 登录 | 项目清单 CSV（带 BOM，Excel 直接打开）；GET 导出全部或 `?status=`，POST `{ids}` 导出所选且顺序一致 |
| GET | `/api/projects/{id}/export` | 登录 | 单个项目的完整报告：Markdown（默认）或 `?format=json` |
| GET | `/api/overview`、`/api/admin/overview` | 登录 | 组合聚合（后者沿用旧大屏路径）；`full=1` 时附加趋势、PM 负载、申报部门、系统涉及度、最新动态、需求承接（全池诊断与承接积压） |

约定：权限不足 403、状态不允许 400、冲突 409；权限校验先于状态校验（无权的人拿不到项目状态信息）。
删除流程（`DELETE /api/processes/{id}`、`/api/admin/processes/{id}`，仅管理员，两条路由共用一个处理函数）会连同它的流程项目及全部关联记录一并删除，界面必须二次确认。删掉的东西在库里不留痕，所以成败各在后端日志里写一行（谁删了哪条，或失败原因）；失败时不再把内部错误原文返回给浏览器。
后端的访问日志、审计与浏览器上报汇总在第 20 节。
JSON 列表字段永远返回数组（Go 侧显式初始化空切片），不返回 `null`。

---

## 13. 后端模块结构

保持单体 `package main` + `net/http`，不引入框架，只按领域拆文件：

```
backend/
  main.go               服务器、newMux() 路由表、提交流程后自动建立项目
  auth.go · users.go    会话（带用户 ID）、登录 / 注册、用户目录、岗位修改
  perms.go              actor、caps、权限矩阵、currentActor()
  projects_model.go     Project / Stage / Review / WorkItem / Comment / Version / Event 等模型与 API 视图
  template.go           内置阶段模板、项目模板快照的取值方法、后台提交的校验、中文文案
  stage_templates.go    阶段模板表、首次启动写入内置模板、后台读写接口
  metrics.go            流程改善指标 ComputeMetrics()、经办候选 HandlerHints()
  store_project.go      建表、建项目、存量迁移 EnsureProjects()、事件与通知写入、批量读取与视图组装
  reviews.go · reviews_http.go   关卡引擎（提交 / 表决 / 撤回 / 通过联动）与接口
  intake.go · intake_store.go · intake_http.go · intake_review.go · intake_export.go
                          需求承接(21 节):自动诊断与规则 / 表与视图 / 承接方案的接口 / 逐点评估与终审 / 报告里的承接一节
  projects.go           路由注册、项目列表与详情、基本信息、状态、成员、回退、跳过、时间线
  overview.go           组合聚合(基础部分 + full=1 的趋势 / 负载 / 来源 / 系统 / 最新动态)
  export.go             项目清单 CSV、单个项目的 Markdown / JSON 报告
  channels.go · channels_delivery.go   外部通知渠道的配置与接口;notifier 实现(群机器人 / SMTP)与后台投递
  workitems.go          工作项、关系、拆分
  comments.go           评论、@提及、简报
  versions.go           版本列表、单版本、指标对比
  notify.go             通知接口与定时调度（逾期 / 评审积压 / 简报到期）
  followup.go           流程定义编辑（PUT）
  *_test.go             规则单元测试；连库的端到端与迁移测试
```

自动建项目：`POST /api/processes` 成功后创建项目（阶段 1、`pending`）并通知管理员"有新流程待立项"；
启动时 `EnsureProjects()` 为没有项目的流程补建，幂等。

---

## 14. 前端信息架构

```
/                      收集表单（现状保留）；顶栏入口：未登录「登录」、已登录「工作台」
/login                 唯一的登录页：任何页面未登录都来这里，登录成功一律进 /work
/work                  工作台（登录后首页）：一张按动作分组的清单，有内容才成卡
                         待我评审（评审人）| 待我初析与指派（PMO、管理员）| 待我终审（PMO、管理员）
                         等我推进（PM）| 我的任务（所有人）
                         右栏：在途 / 参与的项目；需要关注（管理员、CTO、PM）
/projects              流程项目组合：顶部「全池诊断」；看板（按阶段分组）/ 列表；「待 PMO 处理」筛选
/projects/[id]         项目工作区（页内标签）
                         承接（需求承接：进度轨 + 自动诊断 + 当前环节的面板；只在项目有承接阶段时存在，停在承接阶段时默认落在这里）
                         概览（阶段进度 + 关卡状态 + 成员 + 健康度 + 最新简报）
                         计划（工作项看板 / 列表；按阶段、负责人、状态筛选）
                         评审（当前关卡：提交或表决；历史轮次与意见）
                         流程（As-Is / To-Be 流程图并排对比；「编辑表单 / 编辑流程图」）
                         页头的「修改流程」：有权限的人（PM / BH / TH 成员、CTO、管理员）直达流程图编辑器，项目结束后消失
                         动态（时间线 = 事件流）
/inbox                 通知中心
/admin                 → 重定向到 /admin/processes（兼容旧书签）
/admin/processes       后台 · 流程定义（查看、流程图、编辑、删除）
/admin/systems         后台 · 线上系统库
/admin/users           后台 · 用户与岗位
/admin/stages          后台 · 阶段模板
/admin/channels        后台 · 通知渠道
/me                    「我的」：手机底部 Tab 栏的第四页；宽屏访问会回 /work
/monitor               数据大屏（全维度：六个核心数、近 6 个月趋势、阶段分布、在途健康度、
                        项目经理负载、申报部门 TOP5、线上系统涉及度、需求承接（全池诊断）、最新动态；可全屏）
```

- **应用外壳**：所有登录后的页面共用一个外壳（`components/shell/app-shell.tsx`），后台只是其中的第二组导航。桌面上是左侧悬浮侧栏，平板（768–1180）收成图标条，手机换成底部 Tab 栏（工作台 / 项目 / 通知 / 我的）。导航分两组：「工作空间」= 工作台 / 流程项目 / 通知 / 数据大屏；「系统管理」= 后台五个分区，只有管理员看得到。数据大屏是全屏页，不套外壳。导航定义在 `lib/shell-nav.ts`。
- **登录与去向**：全站只有 `/login` 一个登录页。未登录、或任意请求返回 401，都去 `/login`；登录成功一律进 `/work`，首次登录先在工作台改密码，改完留在工作台。已登录的人打开 `/login` 直接回工作台；非管理员打开 `/admin/*` 也回工作台（不再显示"需要管理员账号"的页面）。
- **工作台**：不再分标签页。主列是按动作分组的清单，四类的口径在 `lib/workbench.ts`，工作台页面和侧栏「工作台」后的数字共用同一套计算——任何会改变待办的写操作成功后，外壳会重算这个数字。每组先列最要紧的三条，其余「显示全部」就地展开；四类全空时显示「都处理完了」和按角色给的快捷入口。全局统计（在途、待评审、逾期、阻塞）不再放工作台，归数据大屏。
- **后台**：五个分区各有一条地址，刷新、分享、浏览器后退都正常；页头统一为「大标题 · 一句话说明 · 主操作」，侧栏与页头用同一个名字（`ADMIN_SECTION_META`）。新增类操作（创建账号、新增系统、新增渠道）走页头按钮弹出的表单；列表在桌面上是表格，手机上自动变成卡片行（`components/ui/data-table.tsx`）。阶段模板每个阶段先以摘要卡示人，点开才编辑。
- `/admin` 原有的"跟进看板"早已迁到 `/projects`、"跟进详情"迁到 `/projects/[id]`。
- 流程图对比复用 `FlowGraph`：As-Is 左、To-Be 右，突出"断点数、线下步骤占比、涉及系统数"三项变化。
- 外壳占了视口宽度，泳道与两栏布局的断点按内容区宽度而不是视口宽度判断（看板、计划页用容器查询，项目详情的两栏从 `lg` 提到 `xl`）。
- 移动端：经办主要在手机上做确认和试运行，`/work` 与项目"评审 / 计划"标签按 44pt 触控目标适配。
- 液态玻璃设计系统不变；新增图标沿用语义色（蓝=线上、绿=线下、琥珀=会签、靛蓝=依赖、红=逾期/驳回）。

---

## 15. 度量

**项目与组合**

| 指标 | 用途 |
|---|---|
| 阶段漏斗（各阶段在途数） | 大屏、组合看板 |
| 各阶段平均停留天数、总周期时间 | 找瓶颈阶段 |
| 待评审数、评审平均等待时长 | 发现 CTO / 经办评审积压 |
| 逾期工作项数、阻塞工作项数 | 项目健康度、PM 工作台 |
| 每人负责的在途项目数与逾期数 | 负载 |
| 驳回率、平均评审轮次 | 方案质量 |

**流程改善指标**（由 `steps` 直接计算，纯函数，As-Is 与 To-Be 各算一次做对比）

| 指标 | 定义 |
|---|---|
| 步骤数 | 主步骤数 + 会签内部子步骤数 + 判断节点分支内步骤数（判断节点本身也计一步；分支步骤按并集计） |
| 线下步骤占比 | 线下步骤 / 全部步骤 |
| 断点数 | 线上↔线下衔接数 + 相邻线上步骤系统不互通数（与流程图虚线同口径） |
| 涉及系统数 | 去重后的 `systemName` 个数 |
| 移动端支持率 | 支持移动端的线上步骤 / 全部线上步骤 |
| 会签数 | 会签步骤个数 |

**已实现的组合指标**（`/api/overview`）：在途项目的阶段分布、待评审数与平均等待天数、逾期工作项与逾期阶段数、阻塞工作项数、健康度分布、
按期完成率、已完成项目的平均周期、近 6 个月的收集与完成趋势、每位 PM 的在办 / 逾期 / 阻塞数、申报部门 TOP5、线上系统涉及度。
各阶段平均停留天数、驳回率、平均评审轮次未做。

这组数字在"分析立项"阶段自动填进分析报告，给 CTO 的立项决策提供量化依据；上线后用同一口径对比改造前后。
业务侧 KPI（处理时长、人力投入）在"需求确认"阶段人工录入基线，运营阶段录入实际值。

---

## 16. 与运行期引擎的边界

| | 本文（改造期） | `collab-architecture.md`（运行期） |
|---|---|---|
| 管什么 | 把流程从 As-Is 改造成 To-Be 的**项目** | 按已发布流程**执行业务**的实例 |
| 核心对象 | 项目、阶段、关卡、工作项 | 实例、步骤状态、分支、运行任务 |
| 交接物 | 已发布流程版本（`process_versions.kind='published'`） | 读取该版本作为实例模板快照 |
| 共用 | `users`、`events`、`notifications`、成员与角色解析、权限骨架 | |

运行期引擎是独立的一期（见 17 节 P4），本架构为其预留但不实现。其"任务为并发最小单元、会签分支并行、事件驱动时间线"
与本文明文一致，接入时不需要重构改造期的表。

---

## 17. 分期实施

| 期 | 内容 | 验收口径 |
|---|---|---|
| **P0 地基** ✅ 已实现 | 用户扩充（显示名 / 部门 / 岗位角色）；`perms.go`；`events` 统一；存量迁移 | 存量流程迁移后看板内容不变；越权请求全部 403 |
| **P1 治理主线** ✅ 已实现 | 项目 / 成员 / 阶段 / 关卡引擎；自动建项目；我的工作台；项目概览与评审页；站内通知；按阶段分组的看板 | 一个新流程从提交到 G6 全程走通；会签关卡两人表决、一人驳回的行为正确；旧跟进看板已下线 |
| **P2 计划与协作** ✅ 已实现（甘特 / 列表视图与子任务界面未做） | 工作项（看板 / 拆分 / 阻塞）；评论与 @；项目简报；流程版本化与 As-Is / To-Be 对比；逾期调度 | 必交付物未完成时无法提交评审；To-Be 基线后 As-Is 不可被覆盖 |
| **P3 度量与配置** ✅ 已实现（各阶段平均停留、驳回率未做） | 大屏全维度；阶段模板后台可配；外部通知渠道；导出；修复删除流程 | 指标与手工计算一致；模板改动只影响新建项目（连库用例覆盖） |
| **P4 运行期** | 按 `collab-architecture.md` 实施实例引擎 | 见该文档 11 节 |

P0+P1 是"能用"的最小闭环：没有任务拆解，但 PM / CTO / 经办已经能按关卡推进一个流程。

---

## 18. 风险与待决策

**风险**

| 风险 | 对策 |
|---|---|
| 角色过多导致立项时配置繁琐 | 核心只三个角色；TH / PMO 可选；成员按岗位角色预填 |
| 关卡太重，小改造被流程拖慢 | 管理员可跳过阶段（`skipped`，须填原因并留事件）；P3 起阶段模板可在后台调整（改名、改评审规则、增减阶段） |
| CTO 成为评审瓶颈 | 或签关卡任一通过即过；工作台显示评审积压与等待时长 |
| 存量 As-Is 已被覆盖 | 迁移标注；此后版本化，不再发生 |
| 通知打扰 | 仅角色相关者接收；逾期类每日聚合一次；外部渠道默认只转发节点性事件，个人向的通知要显式勾选 |

**实现时采用的默认（都可以改，改之前请先确认）**

1. **立项方式**：提交即自动建立项目记录并进入「待立项」；**PMO 指派第一位 PM 的那一刻算正式立项**（2026-12-10 用户确定：`projects.started_at` 记的就是这个时间，时间线写「正式立项」，看板把它从「待立项」泳道移到「需求与方案」；最后一名 PM 被移除则回到待指派）。此前的说法是「提交即自动立项」，界面与文档里的「立项时（As-Is）」相应改为「提交时」。
2. **审批人**：CTO 评 G1 / G3 / G4 / G6，BH 会签 G2 / G5；没有另设"业务部门负责人"角色，业务验收由 BH 承担。
3. **TH 角色**：保留为可选的项目角色，不强制使用。
4. **可见性**：维持"登录即可看全部"，没有做项目私有。
5. **附件**：没有做站内文件上传，交付物用文本说明与链接。
6. **运行期**：`collab-architecture.md` 的实例引擎仍排在 P4，未实施。
7. **阶段模板**：标识不可改；增减阶段只能在末尾增、任意位置删，靠上下移排序。改模板不提供"应用到已有项目"。
8. **外部通知**：发到群或一组固定收件箱，不按人定向（系统里没有维护每个人的邮箱或机器人账号）；新渠道不回放历史通知。
9. **删除流程**：连同它的项目及全部记录一并删除（不留孤儿项目），界面二次确认；想保留记录的用「搁置 / 取消项目」。
10. **导出**：清单导出当前筛选结果（CSV），单项目导出 Markdown 报告或 JSON；没有做定时导出与附件打包。

---

## 19. 实现对照（2026-11-24，11-25 补记应用外壳）

**已实现（P0–P3）**

| 内容 | 位置 |
|---|---|
| 用户显示名 / 部门 / 岗位；用户目录；岗位修改 | `auth.go`、`users.go`；后台「用户与岗位」 |
| 项目、成员、七阶段；提交即自动立项；存量流程自动迁移 | `store_project.go`、`projects.go` |
| 关卡引擎：提交、表决（会签 / 或签）、驳回、撤回、通过后自动进入下一阶段、版本快照 | `reviews.go` |
| 回退到此前阶段、跳过当前阶段、搁置 / 恢复 / 完成 / 取消 | `projects.go` |
| 工作项：五种类型、六种状态、阻塞原因、清单、必交付物、依赖、按成员拆分、乐观并发 | `workitems.go` |
| 评论、@提及、简报与健康度 | `comments.go` |
| 流程版本（As-Is / To-Be 基线 / 已发布）与改善指标对比 | `versions.go`、`metrics.go` |
| 站内通知；定时扫描逾期工作项与阶段、评审积压、简报到期 | `notify.go` |
| 组合聚合（基础 + `full=1` 扩展维度） | `overview.go` |
| 阶段模板落库与后台配置；立项时快照进项目，引擎只认项目快照 | `stage_templates.go`、`template.go`；后台「阶段模板」 |
| 外部通知渠道：企业微信 / 钉钉 / 飞书群机器人、SMTP 邮件；后台异步投递、归并、退避重试 | `channels.go`、`channels_delivery.go`；后台「通知渠道」 |
| 导出：项目清单 CSV、单项目 Markdown / JSON 报告 | `export.go`；看板「导出清单」、项目页「导出」 |
| 数据大屏全维度（可全屏） | `frontend/app/monitor/page.tsx` |
| 删除流程时级联删除项目及全部关联记录（此前被外键挡住而失败）；界面二次确认 | `store.go` 的 `Delete`；后台「流程定义」 |
| 日志与排障：每个请求一行的访问日志、请求编号、操作审计、panic 恢复、浏览器与 Next 服务端的日志上报、页面错误边界（20 节） | `backend/logging.go`；`frontend/lib/client-logger.ts`、`instrumentation.ts`、`app/error.tsx`、`app/global-error.tsx` |
| 前端：项目看板、项目工作区（概览 / 计划 / 评审 / 流程 / 动态）、通知中心 | `frontend/components/projects/`、`inbox/` |
| 前端：统一应用外壳（侧栏 / 图标条 / 底部 Tab 栏）、唯一登录页、清单式工作台、后台五个分区各自的地址与统一页头（14 节） | `frontend/components/shell/`、`auth/`、`admin/`、`ui/data-table.tsx`；`lib/shell-nav.ts`、`lib/workbench.ts` |
| 需求承接（21 节）：自动诊断、PMO 初级分析与指派、PM 三条推进线、CTO 逐点技术可行性评估、PMO 终审；全池诊断、大屏面板、导出 | `backend/intake*.go`；`frontend/components/projects/intake-*.tsx`、`lib/intake.ts` |
| 需求承接分析简化 v2（2026-11-29，21.7）：四问表单、逐节点原因 / 实施方式 / 交由、CTO 逐节点结论、跳过 CTO 直接终审、终审 round 0、导出含逐节点结论 | `backend/intake.go`、`intake_store.go`、`intake_http.go`、`intake_review.go`、`reviews*.go`；`frontend/components/projects/intake-solution.tsx`、`intake-assessment.tsx`、`intake-bits.tsx` |
| 测试：规则单元测试；连真实数据库、走真实路由的多角色全生命周期、模板配置、渠道投递、导出与级联删除、存量迁移、需求承接全流程测试 | `backend/*_test.go` |

**实现时定下来的几处（已同步回前文）**

- CTO 是全局岗位，不逐项目添加（4.1）。
- 或签由首位表决人决定，驳回即驳回（5.2）；实现中发现引擎只在会签里处理了驳回，已修正并补测试。
- 回退与跳过是两个接口（12 节）；没有做单独的"手工基线化 / 发布"接口，快照完全由关卡触发。
- 评审人缺位回退系统管理员；环境变量引导的管理员（没有用户行）可以直接裁决但不能作为评审人留票（9.1）。
- 取消项目时，仍在等待的评审一并作废。
- "待谁处理"（`pendingOn`）是派生字段：未指派 PM → `admin`（承接阶段的项目是 `pmo`）；阶段进行中 → `pm`；评审中 → 该关卡的评审角色；承接阶段等终审 → `pmo`。
- **模板改动只影响新建项目**的实现方式：`projects.template` 保存立项时的模板快照，引擎里所有"第几个阶段叫什么、由谁评审、怎么表决"的判断都走项目快照；旧项目没有快照，按内置模板处理（它们本来就是按内置模板建的）。存量流程迁移一律按内置模板建项目，与后台当前模板无关。
- 大屏的阶段分布按**阶段标识**归并：后台改过模板后，新旧项目的同一个阶段落在同一格，名称与顺序取当前模板。
- 需求承接阶段在阶段分布里拆成两格：还没指派 PM 的记在「待立项」，PMO 指派了 PM 即正式立项、记在「已立项 · 分析中」（标识 `pending_start` 与 `intake`，与看板同一口径）。
- 通知渠道默认只转发节点性事件；"任务指派"等要显式勾选。实现中发现钉钉加签被二次 URL 编码（真实接口会拒绝），由单元测试抓出并修正。
- 实现中发现 P0–P2 的回归：每条流程提交后都会自动立项，`projects.process_id` 的外键让"删除流程"直接失败；P3 改为级联删除并补了确认与连库用例。
- **需求承接（2026-11-26）**：挂在第一个阶段上而不是另起一套，G1 的评审单就是技术可行性评估；"优先程度"只约束三条推进线的顺序，不做硬性前置；"流程是否完整"保留为人工核对；不可行的技术点不阻断通过但必须给替代方案。系统里没有 PMO 岗位时由管理员兜底。哪些是用户定的、哪些是我的判断，逐条记在 21 节。
- **承接与简报的表单精简（2026-11-29）**：初析结论预填草稿、推进线批量标注、总述自动草稿、技术点允许 0 个、简报并成「进展 + 备注」两段、新建工作项收进「更多选项」——这批与用户逐条定稿，逐条记在 21.7。
- **应用外壳（2026-11-25）**：登录成功一律进 `/work`，不留"回到原页面"的例外——目前站内没有带着目标地址跳到登录页的链接。手机端加了「我的」页收数据大屏、提交流程、管理后台、个人信息与退出。外壳的内容区不设 `z-index`、背景层退到最底：内容区一旦自成层级，页面里弹出的对话框会被压在侧栏下面。
- **泳道列数按内容区宽度判断**：Tailwind 编译后不带原生的 `@layer`，工具类排在整张样式表的最末尾，同一个元素上单个类名的选择器总被工具类盖住；容器查询规则要带上 `.board-lanes >` 才能接管列数。
- 部署脚本的公网自检改为核对 `/admin/processes`：`/admin` 现在只是重定向，取不到构建指纹。
- **岗位改英文缩写（2026-11-25）**：五个岗位定为 GM、CTO、PM、业务经办、科技经办，界面一律显示缩写；业务经办、科技经办的缩写（BH、TH）是我取的，用户没有指定。存储代码没动，见 4.1。**同日用户要求把 GM 全部改成 PMO**——原"观察者"的显示名改为 PMO（项目管理办公室），权限不变，仍是只读；错误提示里的岗位清单也随改。GM 对应原来的"观察者"，权限没有变——用户列的五个岗位里没有"观察者"，按一一对应处理，这也是我的解读。
- **修改流程放开到项目成员（2026-11-25）**：新增 `caps.editFlow`，项目里的 PM / BH / TH 都能改流程定义（原来只有 PM / CTO / 管理员）；页头加「修改流程」，后台「流程定义」加「编辑」。起因是用户反馈"节点上的人员应该具备流程修改权限，现在没有地方可以修改流程"——"节点上的人员"我理解为项目里的 PM / BH / TH 成员，流程节点上登记的自由文本人员要先由 PM / CTO 拉进项目才有账号和权限。
- **线上「删除失败」查不出原因（2026-11-25）**：用户在生产点删除流程，界面提示「删除失败 / 请稍后重试」。排查结论是这次删除没有被执行——流程和项目都还在，PostgreSQL 没有任何错误记录，后端容器也不记请求；逐层探测（公网经 Cloudflare、服务器直连前端容器、直连后端）DELETE 都能到后端。最可能是请求在公网链路上丢了（本机发一个空请求要 9 秒），但当时隧道、前端容器、后端都不记请求，前端又把所有错误都显示成同一句话，无法证实。之后加了三样：后端访问日志（写请求与失败请求）、删除流程成败各记一行、前端显示真实的失败原因（`lib/auth.ts` 的 `transportError`）。

**未实现（P4 及以后）**

- 各阶段平均停留天数、驳回率、平均评审轮次；"轻量模板"一键切换（现在靠在阶段模板里增减阶段实现）。
- 甘特图 / 时间线视图、子任务界面（数据模型与接口已支持父子工作项，界面只展示"拆分出的子任务"）。
- 运行期实例引擎（`collab-architecture.md`）。
- 转交、加签：评审人不能转给别人或临时加人（新任 CTO 可补票）。

**已知限制**

- 数据互通结论只记录"是否互通"一个布尔值，不记录是针对哪两个系统作答的；步骤被调序或被插入会签后，旧结论会沿用到新的系统组合上（界面只在该问题成立时展示结论）。
- 流程定义的"当前工作副本"被编辑时不会自动提示哪些在途项目受影响。
- 通知在浏览器里靠 30 秒轮询刷新。
- 调度扫描与外部通知投递按**单实例部署**设计，没有加咨询锁；多实例会重复扫描（站内通知有幂等键，外部投递有投递记录主键，但同一轮里可能重复发出）。
- 逾期与"每天只提醒一次"的判定用数据库时区的日期；数据库容器若不是东八区，边界会偏移几个小时。
- 外部通知发到群或固定收件箱，不按人定向；SMTP 登录要求连接已加密（465 / SSL 或 STARTTLS）。
- 机器人接口的真实应答没有在真实环境验证过：三种机器人的报文与加签按官方文档实现，并用假服务器核对了报文格式与签名算法；上线前请用后台的「测试」按钮各验一次。
- 模板里新增、没有约定标识的阶段，看板泳道按位置归并：最后一个阶段归"运营优化"，最后一个带关卡的阶段归"验收"，其余归"改造实施"。

---

## 20. 日志与排障（2026-11-25）

**起因**：当天线上一次「删除流程失败」查不出原因。从浏览器到后端要经过 Cloudflare 隧道和前端容器，这两层出了状况，服务器上看不到痕迹；后端和前端容器都只记启动日志；界面上所有失败都显示成同一句「请稍后重试」。数据库里没有任何错误、流程也没被删，只能推断请求没有被执行，无法证实。

**目标**：出了问题，拿着用户报的一个编号，在一处日志里就能看清「谁、在哪个页面、做了什么、请求到没到后端、后端返回了什么」。

### 20.1 结构

三路日志汇到后端的一条流里（`docker logs flow-prod-backend`）：

| 来源 | 入口 | 记什么 |
|---|---|---|
| 后端自身 | `backend/logging.go` | 每个请求一行、操作审计、崩溃与堆栈、定时任务与外部通知的失败 |
| 浏览器 | `frontend/lib/client-logger.ts` → `POST /api/logs` | 页面报错、没接住的 Promise、`console.error`、资源加载失败、发不出去的接口调用 |
| Next 服务端 | `frontend/instrumentation.ts` → `POST /api/logs` | 服务端渲染与路由处理抛出的错误（Next 官方钩子 `onRequestError`） |

### 20.2 后端

- **中间件链**（`newHandler`，生产与端到端测试共用）：访问日志在最外层 → panic 恢复 → 安全头 → CORS。
- **访问日志**：每个请求一行 `msg=request`，字段 `req method path status dur bytes ip [query] [user role] [cf_ray] [err] [slow]`。2xx / 3xx 是 INFO；4xx 是 WARN，5xx 是 ERROR，都带上响应里的错误说明（`err=`）；超过 2 秒按 WARN 并标 `slow=true`。高频轮询的成功请求（`/api/notifications`、`/api/overview`、`/api/health`）和日志上报本身降到 DEBUG。
- **请求编号**（`X-Request-Id`）：沿用请求带来的合法编号（8–64 位字母、数字、`_`、`-`），否则生成 16 位十六进制；写回响应头，并放进请求的上下文。`requestLogger(r)` 取出带 `req` 的日志器，审计、`writeErr`、删除流程等都用它，和访问日志那一行靠 `req` 对应。
- **真实错误只进日志**：`writeErr` 对非业务错误回「服务异常，请稍后重试」，真实原因带 `req` 记 ERROR。早期接口里另有 19 处仍把 `err.Error()` 写在响应里返回，这次没有改接口——它们的失败由访问日志在 5xx 那一行原样记下 `err=`。
- **panic 恢复**：处理函数崩溃不再直接断连接，记 `msg=panic` 和堆栈，回一个带 `requestId` 的 500；`http.ErrAbortHandler` 照常放行。
- **审计**（`msg=audit`，`action` 取值）：`auth.register`、`auth.login`、`auth.login_failed`、`auth.login_locked`、`auth.logout`、`auth.password_wrong`、`auth.password_change`、`user.profile_update`、`user.create`、`user.update`（含管理员改用户名 / 系统角色，改用户名时记 `new_username`）、`user.password_reset`（管理员重置密码，只记目标用户不记口令）、`user.delete`、`template.replace`、`channel.create` / `update` / `delete`（只记「密钥是否改过」，不记密钥本身）、`system.create` / `delete`、`process.delete`。项目内的推进、评审、回退等动作已经在 `events` 表里，日志不重复记；访问日志里有「谁、何时、调了哪个接口」。
- **上报接口** `POST /api/logs`：不要求登录（公开的收集表也会出错），所以有三道闸——每个来源地址每分钟 60 批、单批不超过 64KB 与 20 条、逐字段截断。级别按上报的映射，不认识的按 INFO；登录人以后端会话为准，不信上报里自己写的。内容一律当不可信文本处理：去掉控制字符，输出时转义。
- **定时任务与外部通知投递**：失败记 ERROR（panic 带堆栈），发送失败记 WARN，每轮正常跑完是 DEBUG。

### 20.3 前端

- **`authFetch` / `authFetchBlob`**：每次调用生成请求编号，放在 `X-Request-Id`。两类失败会自动上报——后端自己记不到的那两类：请求没发出去，回来的不是后端的 JSON。后端处理过的失败（4xx、5xx 的 JSON 响应）不重复上报。5xx 的界面提示带「编号」；4xx 的业务提示不带，免得提示变长。
- **`ClientLogger`**（根布局里挂一次）：全局监听 `error`（捕获阶段，含资源加载失败）、`unhandledrejection`，并接住 `console.error`。同一句话 1.5 秒内合并计数，每分钟最多收 40 条，本地最多留 60 条；发不出去就存在浏览器里，退避重试（3 秒起、最长 1 分钟），后端返回 400 / 413 的批次直接丢弃。
- **错误边界**：`app/error.tsx` 接住单个路由的渲染错误，显示「这个页面出错了」和编号，可以重试；`app/global-error.tsx` 是根布局自己出错时的最后一道防线。此前这两类错误只有用户看得见。
- **不重复上报**：React 的渲染错误先走 `console.error`，再到错误边界。边界用 `attachToReportedError` 把分类和编号补到已经记下的那一条上，不另记一条；流程图加载失败的边界同样只改分类（`chart-load`）。

### 20.4 怎么用

见 README「日志与排障」。核心是一条命令：`docker logs flow-prod-backend --since 2h | grep 'req=<编号>'`。浏览器的 `tag=api` 和后端的 `msg=request` 两行都有，说明请求到了后端；只有浏览器那一行，说明没到。

### 20.5 边界与已知限制

- 日志只留在容器里，每个容器约 100MB（`docker-compose.prod.yml` 的 `x-logging`），能留多久取决于访问量；要留更久得自己采集（`FLOW_LOG_FORMAT=json`）。
- 浏览器日志依赖页面还开着：出错后用户立刻关掉页面、而当时又发不出去，这一条要等下次打开本站才补发；换了浏览器或清了站点数据就没了。
- 来源地址取自 `CF-Connecting-IP` / `X-Forwarded-For`，是上游代理报告的值，只供排查参考；限流与鉴权仍然只信 `FLOW_TRUSTED_PROXY`。
- 上报来的浏览器日志谁都能发，只能当线索，不能当事实依据。
- 轮询接口的成功请求在默认级别下不记；想知道「某个读接口有没有被调用」要临时开 DEBUG。
- 这一套要部署之后才在生产生效。此前的线上版本各层都不记请求，那时出的问题查不出来就是查不出来了。

---

## 21. 需求承接（2026-11-26）

**起因**：用户要求在"业务流程收集完成之后、改造实施之前"加一段固定的承接流程——PMO 先做初级分析，完成后指派一名或多名 PM；
PM 负责整体推进（流程是否完整；线下节点转线上、系统不互通、线上节点移动化各自的原因与解决方案），可以指派多名 BH、申请 CTO 协助，
最后给出全部线上化与移动化的综合方案；CTO 评估技术可行性；整体流程与方案交回 PMO 终审。

### 21.1 挂在哪里

不另起一套，挂在阶段模板的**第一个阶段**上（内置模板的「分析立项」，标识 `intake`）。只有标识为 `intake` 的阶段排在第一位时才生效——
初级分析与指派发生在 PM 到岗之前，只有第一阶段能等。排在别处或不出现时项目仍按普通关卡走：旧模板立项的存量项目、以及后台把模板改成
没有承接阶段之后新建的项目，都是管理员指派 PM 的老路。

### 21.2 环节

环节是派生字段 `phase`（不落库），由阶段状态、有没有 PM、是否完成初级分析、等不等终审判出来（`intakePhase`）。
技术可行性评估是**可选**的（2026-11-29 v2）：存在系统不互通节点、或有节点选了分行实施时必须走；都没有且 PM 不需要时跳过，不起评审：

```
收集完成 ─▶ triage          ─▶ assign      ─▶ advance     ─▶ assess            ─▶ final        ─▶ done
            待 PMO 初级分析    待指派 PM      PM 按优先级推进  技术可行性评估(可选)   待 PMO 终审       承接完成
                 │ 没做初级分析、没有 PM     │ 已初析、没有 PM  │ 第一位 PM 到岗      │ 提交承接方案     │ 评估通过       │ 终审通过
                 └── 管理员可以不做初级分析直接指派 ──────────────┘  ┌─ 不互通 / 分行实施 / PM 主动要求 → 起评审 ─┐
                                                                     └─ 都没有且 PM 选「不需要」→ 跳过 CTO,直接置等终审(不起评审) ─┘
                                                   ▲────────── 终审退回整改：回到 advance，重提后另起一轮 ──────────┘
```

### 21.3 自动诊断

流程一提交就按收集数据算出三类节点各有多少（`Diagnose`，纯函数）。口径与「流程改善指标」里的断点、流程图里的虚线完全一致：

| 类别 | 口径 | 解决顺序 |
|---|---|---|
| 线下节点 | 办理方式为「线下办理」的步骤；会签按内部子步骤计 | ① 第一优先 |
| 系统不互通节点 | 与上一步系统不同、且标注了「数据不互通」。上一步是会签时取各方最后一个子步骤逐一比较，任一不同即算；上一步是线下时不涉及 | ② 第二优先 |
| 无法实现移动端节点 | 线上办理且「不支持移动端」 | ③ 第三优先 |

同一节点可能同时计入两类。诊断的基准是**立项时**的流程（As-Is 快照）；承接页同时给出当前工作副本里还剩多少。
节点标识带长度前缀（`m:<长度>:<id>`、`c:<步骤>:<长度>:<id>`，没有 ID 的按位置 `m:#n`），不会碰撞。

**三个优先级怎么用**：用户给的是"优先程度为：优先解决线下节点转线上，系统不互通，线上节点移动化"。2026-11-29 v2 起它落地为
两个问题节点的分组顺序（原因分析先列线下组、再列移动端组；实施方式区按 线下 → 移动端 → 不互通 的顺序去重排列）与界面上
「先定下哪些节点转为线上，才能确定最终的跨系统衔接、以及需要移动化的线上节点范围」的说明；约束的是呈现顺序，不要求 PM 做完前一类才能填后一类。

### 21.4 各环节的规则

1. **初级分析**（PMO；管理员兜底）：改造价值、复杂度、优先级、目标完成日、流程是否完整（结构完整 / 有缺口 + 缺口说明）、分析结论。
   可以随时保存；「完成初级分析」要求价值、复杂度、完整性、分析结论齐备。PMO 必须完成初级分析才能指派第一位 PM。
   初级分析在指派第一位 PM 时锁定，之后价值与复杂度由 PM 维护。
2. **指派 PM**（PMO；管理员兜底）：一名或多名，其中一名主负责——第一位到岗的是主负责，可以改；主负责离开后取最早到岗的。
   指派后阶段 1 进入进行中。之后 PMO 仍可增补 PM、更换主负责；最后一名 PM 被移除时阶段回到待开始，重新等指派。
3. **PM 分析**（2026-11-29 v2 重写为四个问题）：① 流程是否完整——结构完整 / 有缺口；有缺口时给「去补全」直达流程定义编辑，
   补全并确认「结构完整」才能提交（缺口说明选填）。② 原因分析——线下组的每个节点、移动端组的每个节点各写一条原因（逐节点、不合并），
   可按节点「交由」项目里的一位 BH：被交由的 BH 收通知、只能改自己节点的原因；方案、完整性与提交始终归 PM。系统不互通的节点
   不写原因——提交后由 CTO 逐节点给出衔接结论；同一节点既不互通又不支持移动端时只在移动端写。③ 线上化方案（2026-12-14 同日
   晚些时候由「按条填写」修订为按节点写，见 21.7 的 2026-12-14 记录）——全部问题节点按 node_key 去重后逐节点一行：选实施方式
   （总行实施默认 / 分行实施，选分行的必须移交 CTO）+ 写一句「这个节点怎么线上化」（`nodes[].plan`，每个问题节点必填，缺的行
   在输入框下给红字「还没写」）；原「整体方案」降级为选填的「补充说明」（按条、最多 30 条，空态是安静的「添加一条」，无草稿预填、无红状态）。
   ④ 技术支持——存在系统不互通节点或分行实施节点时锁定「必须移交 CTO」（不可取消，副标题注明结论交回后由 PM 跟进实施上线）；
   否则 PM 自选不需要（默认，提交后直接等 PMO 终审）/ 需要（给 CTO 留话选填）。
   提交门槛（`intakeMissing`）：完整性确认「结构完整」+ 每个线下节点与移动端节点的原因（缺项提示精确到节点）+ 每个问题节点
   一句怎么线上化（缺项提示「「节点名」怎么线上化」，节点清单同 `problemNodeRefs`：线下 → 移动端 → 不互通去重；只不互通的
   节点也要写方案）+ 改造价值与复杂度已评估。补充说明不计入缺项。旧的线级 reason/solution、总述拼句、节点三态标注、技术点、
   批量标注从界面退场；存量项目的旧数据收进只读「历史承接记录」，旧线级原因预填进每个节点的原因框。
   提交评估的准入条件（`intakeMissing`，2026-11-29 v2 重写；2026-12-14 起方案部分改为逐节点）：完整性确认「结构完整」（有缺口要先补全）；
   每个线下节点与移动端节点的原因（缺项提示精确到节点）；每个问题节点一句怎么线上化；改造价值与复杂度已评估。
   系统不互通的节点不写原因、不计入缺项（但要写怎么线上化）。
4. **申请 CTO 协助**：PM 在推进中写明事项发起，通知全部 CTO；CTO 响应加入后记入团队与动态。还没人响应的申请可以撤回；
   PM 或协助中的 CTO 可以结束。承接通过时仍在进行的协助自动结束。
5. **技术可行性评估**（CTO；2026-11-29 v2 起可选、重写）：就是 G1 这一轮评审单（9.1 第 10 条），只在移交时出现。
   只读区是整份分析：逐节点的原因（线下组、移动端组）、逐节点的怎么线上化、补充说明（没写不显示）、给 CTO 的话。「逐节点分析」区仅当存在不互通或分行实施节点时出现，
   分两组必填：系统不互通 · 衔接结论（每处一行，胶囊带「A ← B」衔接方向）、分行实施 · 可行性结论（每个分行节点一行，琥珀底）；
   缺项精确到节点、没填齐不能通过；表决请求体可以带逐节点结论先存再表决。总体意见选填 + 表决（通过转 PMO 终审 / 退回须写原因，
   退回回 PM 分析修改重提）。PM 主动要求评估但两类对象都没有时没有逐节点区，只总体意见 + 表决。原来的「结论四格 / 技术点逐点结论 /
   沿用上一轮」退场——存量项目（评审开始时已存在技术点的轮次）按旧规则走完，技术点逐点结论入口保留。
6. **终审**（PMO；管理员兜底）：通过归档 / 有保留通过（必须写保留意见）/ 退回整改（必须写原因与整改要求）。通过 → G1 通过、进入阶段 2；
   退回 → 回到 PM 分析，PM 修改后重新提交（要不要 CTO 可以重新选）。终审记录全部保留。跳过 CTO 的提交没有评审单：
   终审不再读评审单、轮次记 0，界面上写「直接提交」。评估通过后超过 3 天没人终审，每天提醒一次 PMO 与管理员。

### 21.5 待谁处理、通知与数据

- 承接阶段还没有 PM、或承接方案已提交在等终审时，`pendingOn = pmo`（5.3）。
- 通知：新流程提交（PMO 与管理员）、移交 CTO 分析（「提交了承接方案，请你逐节点分析」）、跳过 CTO 的提交（成员「已提交承接方案，等待 PMO 终审」+
  PMO 终审待办）、加入 CTO 协助、评估通过待终审、终审通过 / 退回、推进线指定了负责人（存量）、节点原因交由（「『节点名』的原因交给你分析」）；
  都落到项目的「承接」标签。
- 数据是第 7 节里的七张 `intake_*` 表（v2 新增 `intake_node_analyses`）与 `projects` 上的六列，全部随项目级联删除。
- **存量项目**（升级后才有的功能）：还停在阶段 1 的项目自然进入对应的环节（没有 PM 的等 PMO 初级分析；已有 PM 的直接从 PM 分析接上）；
  已经通过阶段 1 的项目记为「无承接记录」，不显示「承接」标签，导出里如实说明。判断只看 `projects.intake_passed_at`
  （PMO 终审通过时写入）——这个阶段被直接跳过的项目同样没有承接记录。升级前写下的线级原因 / 方案、节点三态标注、技术点与历次评估
  原样保留（只读历史），已在评审中的轮次按旧规则走完。

### 21.6 界面与导出

- **项目工作区**多一个「承接」标签，排在最前；项目停在承接阶段时默认落在它上面。顶部是六步进度轨与自动诊断，主体按环节换成
  当前角色的面板，右栏是承接团队、CTO 协助与承接动态（同一个人的连续细碎改动并成一条）。
- **工作台**：「待我初析与指派」「待我终审」两组（PMO 与管理员）；评审直达「承接」。
- **流程项目**：顶部「全池诊断」通栏、待初析提示条、卡片上的三类节点数与构成条、「待 PMO 处理」筛选。
- **数据大屏**：「需求承接 · 全池诊断」面板（三类节点合计、各涉及多少条流程、待初析与待终审的个数）；最新动态里上墙的是
  完成初级分析、提交 / 通过技术可行性评估、终审通过 / 退回。
- **导出**：清单 CSV 末尾四列（承接环节、三类节点数）；Markdown 报告的「需求承接」一节（初级分析、诊断、逐节点的承接数据与线级历史、
  CTO 逐节点结论、存量的技术点与逐轮评估、终审记录——跳过 CTO 的终审对象写「承接方案（直接提交）」）；JSON 的 `intake`、
  `intakeAssessments` 与 `intakeNodeAnalyses`。

### 21.7 实现时定下来的

**2026-11-29 分析简化 v2（与用户逐条定稿，高保真原型 intake-v2.html）**：

- PM 分析页重写为四个问题（原型情形 A/B）：流程是否完整 → 逐节点原因 → 实施方式 + 整体方案 → 要不要 CTO。
- 原因逐节点：每个线下节点、每个不支持移动端的节点各写各的、不合并；「交由」按节点交给一位项目 BH，被交由者收通知、只能改自己节点的原因；
  同一节点既不互通又不支持移动端时只在移动端组写；系统不互通的节点 PM 不写原因。
- 实施方式是节点属性：全部问题节点按 node_key 去重（双计入只出现一次、带类别小标签），逐个选总行（默认）/ 分行；选分行的行琥珀高亮，
  且流程必须移交 CTO。
- CTO 强制触发的两类：诊断存在系统不互通节点；任一节点选了分行实施。锁定时 PM 不能取消；都没有时 PM 可自选要不要（默认不需要）。
- 跳过 CTO：不起评审，直接置等终审（`final_review_id` 为空）；撤回不适用（起评审才有得撤）；终审轮次记 0，导出写「直接提交」；
  生命周期轨「技术可行性评估」显示 – 与「未涉及」，第 5 格到第 6 格的连线不点亮。
- CTO 评估页（原型情形 C）重写：只读区 + 逐节点分析（衔接结论 / 可行性结论，缺项精确到节点、没填齐不能通过）+ 总体意见 + 表决。
- 退场：线级 reason/solution、总述拼句草稿、节点三态标注、技术点机制、批量标注按钮、「沿用上一轮」。
  存量项目升级后：旧线级原因预填进每个节点的原因框（用户可改），旧数据收进只读「历史承接记录」折叠区；已在评审中的轮次按旧规则走完
  （技术点逐点结论的入口与校验仅对这类轮次保留）。
- 有缺口时给「去补全」按钮，直达流程定义编辑（复用提交人「修改需求」的 EditProcessModal 打开方式）；缺口未确认「结构完整」计入缺项。

**2026-11-29 表单精简（同日早些时候，与用户逐条定稿）**：

- PMO 初析的「分析结论」为空时，按自动诊断预填一句草稿（共 N 个节点：线下 X、系统不互通 Y、无法移动端 Z + 按优先级推进的三条线）；可改可清空，已写过的不覆盖。
- 推进线的原因与解决方案保留必填，提示语义收紧：原因 = 这类问题节点的成因；解决方案 = 怎么解决这条线，让整个流程实现线上化与移动化。
- 有节点的推进线给「全部标为方案已定 / 无需处理」的批量标注（一次提交这条线的全部节点），说明字段保持选填。
- 综合方案总述保持必填；为空且每条有节点的线都写了方案时，自动把三条线方案各取一句拼成草稿填入——只在为空时填、清空后不反复强填，另给「重新生成草稿」。
- 技术点允许 0 个：不再作为提交评估的准入条件；CTO 没有技术点时直接表决，总体结论按全部可行算（21.4 规则 3、5 已同步）。
- 项目简报由固定四栏并成两段：本期进展（必填）+ 备注（选填，可写下期计划、风险与阻塞、需要的支持）；旧字段接口仍接受，存量简报在展示与导出时拼进「备注」（第 10 节已同步）。
- 新建工作项只露类型、标题与负责人，其余收进「更多选项」折叠区；默认值不变（任务、优先级中、当前阶段），编辑态不折叠。

**2026-12-14 线上化方案按节点写（同日晚些时候修订，取代当天早先的「按条填写」稿）**：

- 线上化方案跟着节点走：卡片③的「逐个节点写怎么线上化」给每个问题节点一行（`problemNodeRefs`，`backend/intake.go`：线下 →
  移动端 → 不互通，按 node_key 去重，与实施方式同一份清单）——一行 = 节点胶囊 + 类别小标签 + 输入框（占位「这个节点怎么线上化？」）
  + 总行 / 分行实施；离开输入框即保存该节点。组件在 `intake-solution.tsx` 的 `PlanRow` / `SolutionCard`，行与缺项的同口径清单在
  `lib/intake.ts`（`planMissing` / `problemNodes`）。
- 存储：`intake_node_plans` 加 `plan TEXT`（一句话，去首尾空白、限长同 `reason`）；读取经 `GET /api/projects/{id}/intake` 的
  `lines[].nodes[].plan`（`NodeView.plan`），写入走 `PUT /api/projects/{id}/intake/solution` 的 `nodes[].plan`。
- 权限与节点数据同一口径：能管理项目的（PM / CTO / 管理员 / 被交付管理项目的 BH）与推进线负责人可写；被交由的经办只能改自己
  节点的原因，请求里带 `plan`（或 `impl`）即 403（`backend/intake_http.go`）。
- 缺项规则（`intakeMissing`，`backend/intake_store.go`）：每个问题节点都要写一句怎么线上化，缺项提示「「节点名」怎么线上化」，
  输入框下给红字「还没写」（不再另加行内徽标），提交卡记「还差 N 项」；只不互通的节点要写方案但
  仍然不写原因（衔接结论归 CTO）。
- 原「整体方案」降级为选填的「补充说明」：仍按条填写（`summaryItems`：一行一件事、去首尾空白、空条丢弃、一次最多 30 条，
  编辑器与上限数在 `intake-summary-items.tsx` 与 `lib/intake.ts`，服务端准绳在 `backend/intake_http.go`）；空态是安静的
  「添加一条」→「再添加一条」，无草稿预填、无「重新生成草稿」、无红状态；不计入缺项。存量整段 `summary` 与旧条目原样保留为
  补充说明（`intakeRow.items()` 在没有条目时把整段当一条返回）。
- 推进单元：`intakePlanUnits`（`backend/progress.go`）的 `summary` 单元由「整体方案」改名「线上化方案」，任一问题节点没写方案即
  todo；补充说明不再是一条单元。
- 只读视图（CTO 评估、PMO 终审、只读承接页）逐节点显示「怎么线上化 …」，补充说明为空时整段隐藏；导出报告逐节点
  「…：怎么线上化 <内容>」、「补充说明」按条列清单、没写就整段省略（`backend/intake_export.go`）；
  `summary` 仍恒等于条目的换行拼接（`buildIntakeView` 里成对生成），两套口径不会不一致。

用户明确给的：这段承接流程的六个步骤与各自的人；CTO 评估的是技术可行性；三类节点的自动诊断；三个优先级的先后。
下面这些是实现时的设计判断，**用户没有逐条确认过**：

- 挂在第一个阶段上而不是另建模块：复用关卡引擎、事件、通知、导出，G1 的评审单就是技术可行性评估。
- "优先程度"只约束顺序，不做硬性前置。
- "流程是否完整"保留为人工核对项（结构完整 / 有缺口），系统不自动判断流程结构是否完整。
- 不可行的技术点不阻断通过，但必须给替代方案，总体结论为有条件通过（存量轮次）。
- 节点的处理状态是进度标注，不要求全部"方案已定"才能提交（存量展示）。
- 系统里还没有 PMO 岗位时，由管理员兜底做初级分析、指派与终审。
- PMO 可以指派任何项目的 PM，与项目有没有承接阶段无关。
- 等终审期间阶段在数据上仍是"评审中"，界面与导出里说成「待终审」；跳过 CTO 的提交同样把阶段记为评审中、方案锁定到终审结束
  （与起评审的等终审状态一致，这样重复提交自然被"阶段不在进行中"拦住）。
- v2 的实现判断（2026-11-29）：旧 `lines` 接口保留接受但不再必填（存量兼容），`status` 不再写新值；旧线级原因预填进节点原因框是
  前端行为，服务端不做数据搬迁；跳过 CTO 的通知复用 `intake_final_pending` 类型（带「未申请 CTO 评估」字样），提交事件用新类型
  `intake_submitted`；交由通知与事件用新类型 `intake_node_assigned` / `intake_node_analyzed`。

### 21.8 已知限制

- 诊断按立项时的流程算；之后修改流程定义不会改写已经写好的原因与方案，已被消除的节点不能再标注（界面提示刷新）。
- 承接阶段被跳过、项目被取消或搁置时承接暂停，恢复后从原环节继续；跳过会清掉等终审的状态。
- 被交由节点原因的 BH 只收到通知，工作台不单列"我负责的节点"。
- 外部通知渠道默认不转发承接的个人向通知（节点交由等），要转发需在渠道里勾选。
- 存量项目里已在评审中的轮次按旧规则走完：技术点逐点结论的入口与校验只对这类轮次保留，新的轮次一律走逐节点结论。

---

## 22. 推进监控（2026-12-02）

**起因**：PM 接手后可以把节点原因交给 BH 写，也可以自己写，但系统只在阶段层面记「进行中」，看不出一件事交给了谁、等了几天、几天没人动。
界面设计稿在 `design/liquid-glass/progress-monitor.html`。**原则：PM 与 BH 不是技术人员**——每页只回答「我现在要做什么」，
不出现百分比、预期天数与术语，每行只放一个按钮。

### 22.1 推进单元与五种状态

要人做的每件事是一个**推进单元**（`backend/progress.go`，判定只在 `computeProgress` 一处，列表、详情、工作台、大屏与提醒共用）：

| 阶段 | 单元 |
|---|---|
| 承接（PM 推进中） | 每个线下 / 移动端节点的原因、实施方式、线上化方案（逐节点，任一问题节点没写就是待办）、CTO 协助请求 |
| 承接（评审中） | 技术可行性评估、等 PMO 终审、协助请求 |
| 其余阶段 | 当前阶段的必交付物；在途且阻塞或过截止日的工作项；待决评审 |

状态一律大白话：`ok` 顺利、`wait` 在等别人、`stall` 没动静、`late` 已超期、`block` 卡住了（单元另有 `todo` 还没做、`done` 已完成）。

**节点原因的四种情况**：原因空且没交由 → 该主负责 PM 写；原因空且已交由 → 在等被交由的 BH（过截止日变已超期）；
原因非空、已交由、未确认 → 等 PM 确认；原因非空且（PM 自己写的 或 已确认）→ 完成。原因被改过要重新确认。

**「几天没动」**：`events` 里最近一条进展事件距今天数（白名单 `progressEventKinds`：写原因 / 线上化方案 / 实施方式、确认、
工作项状态变化、评审提交与表决、进入阶段、加成员、协助申请与加入）。没有进展事件时从阶段进入（或项目创建）算起。

**项目级状态**（严重度从高到低）：有单元过截止日 → 已超期；有阻塞 → 卡住了；「几天没动」≥ 阶段预期天数的一半
**且 PM 自己手上还有事** → 没动静；有在等的 → 在等别人；否则顺利。事都交出去了只算「在等别人」，不怪 PM。

### 22.2 数据与接口

- `intake_node_plans` 加 `assigned_at`（交出时间）、`due_date`（截止日）、`reason_at`（写完时间）、`confirmed_at` / `confirmed_by`。
  `PUT /api/projects/{id}/intake/solution` 的 `nodes[].dueDate` 可设截止日（空串清除）；没设时按所在阶段的截止日。
- 阶段模板加 `expectedDays`（内置：分析立项 10、方案设计 15、其余 10）；进入阶段时若该阶段没有截止日，写「进入日期 + expectedDays」；
  `PATCH /api/projects/{id}` 的 `stageDueDate` 可改当前阶段的截止日。存量在途阶段启动时幂等补齐（`EnsureStageDueDates`）。
- `GET /api/projects` 每项带 `progress` 摘要（`state / reason / stalledDays / waitDays / lateDays / todo / waiting / mine / done`），
  支持 `?progress=ok|wait|stall|late|block|attention`（attention = 没动静 + 已超期 + 卡住了）；默认排序改为要紧的在前。
- `GET /api/projects/{id}` 带完整 `progress.units`（要留意的在前，已完成在最后）。
- `GET /api/me/progress`：**别人交给我、我还没写**的原因（跨项目，带 `line` / `nodeKey` 供直达）。PM 自己该写的不算。
- `POST /api/projects/{id}/progress/remind` `{key}`：给该单元的负责人补发一条通知，每人每单元每天一条。
- `POST /api/projects/{id}/intake/nodes/confirm`、`…/takeover` `{line, key}`：PM 确认 BH 写的原因；收回交出去还没写的原因（会通知 BH）。
- `GET /api/overview?full=1` 加 `progress`：要盯的项目数、各阶段平均停留天数（含在途阶段，超过预期标黄）、「现在在等谁」。
- `POST /api/projects/{id}/updates` 加可选 `healthOverride`（PM 选的健康度与系统建议不同时为 true）。

**提醒**（`notify.go`，都是每天一次）：交由后满 2 天没写提醒 BH、满 5 天提醒主负责 PM；项目「没动静」每天提醒主负责 PM，
「几天没动」达到阶段预期天数时同时通知 CTO 与 PMO；协助申请满 2 天没人加入提醒全部 CTO。

新事件：`intake_node_confirmed`、`intake_node_taken_back`、`progress_reminded`。

### 22.3 界面

| 位置 | 内容 |
|---|---|
| 工作台 · PM | 「今天要做的」按 没动静 / 已超期 / 在等别人 分组，每行一个按钮（去写 / 去看看 / 提醒一下），顺利的收起 |
| 工作台 · 被交由的人 | 「{主负责 PM} 请你帮忙的」，一行一条，「去写」直达承接页那个节点的原因输入框 |
| 项目概览顶部 | 一句话结论 + 「需要你留意的」（最多 6 条，其余收起）；提醒过之后按钮变成「我自己来写」 |
| 流程项目 | 筛选「全部 / 要留意的 / 在等别人 / 已超期」，默认停在「要留意的」；卡片只有一句人话与状态色条 |
| 数据大屏 | 「项目推进情况」：要盯的项目、每一步平均花几天、现在大家都在等谁 |
| 写简报 | 「项目顺不顺利」三选一（一切顺利 / 有点风险 / 问题很大），按推进状态预选并说明理由 |

### 22.4 已知限制

- 列表与大屏对每个项目各取一遍判定数据（十来条小查询）；项目到几百条时要改成批量取数。
- 「每一步平均花几天」把在途阶段也算进去，数会偏小。
- 「卡在谁手里」只统计别人等了这个人几天，不是个人产出。
- 阶段模板的「预期天数」只用于算截止日和「没动静」的门槛，界面上不直接显示；后台改模板页还没有它的输入框。
- 简报弹层与大屏面板只核对了数据与类型，没有在浏览器里逐屏走查（工作台、概览、列表、承接页走查过）。

---

## 23. 整体交付：PM 把项目交给 BH 管理（2026-12-14）

**起因**：PM 顾不过来时，把整个项目交给项目里的一位 BH 推进——不是逐件事授权，而是整体交付：被交付的 BH 在这个项目里与 PM
同权，PM 自己的权力原样保留，随时收回。没有接受环节，交给即生效。

### 23.1 规则

- 交付与收回是同一批人的动作（`caps.transfer` / `caps.takeBack`，`backend/perms.go`）：项目 PM，CTO 与管理员兜底。
  被交付的 BH 自己不能再转交给别人（接口不认，界面对 TA 也不显示这两颗按钮）；PMO 无权交付。
- 只能交给**这个项目里现役的 BH**（`project_members` 里 `role = handler`），不是 BH 或不在项目里 400「只能交给这个项目里的
  BH（业务经办）」；重复交给同一个人是空操作（不记事件、不通知）；项目已结束或取消 400「项目已结束，不能再调整管理」；
  收回没有交付过的 400「当前没有交给 BH 管理」；无权 403。
- 端点 `POST /api/projects/{id}/manager`，请求体 `{userId}`，空串 = 收回。事务里更新 `projects.manager_id`，同一事务写事件、发通知。
- `loadCaps` 把 `manager_id` 解析成 `caps.Manager`（见 4.2）：被交付的 BH 在这个项目里 `manage()` 为真——改计划与项目信息、
  提交 / 撤回评审、回退阶段、写承接方案的整体字段与方案、分配 BH（`canAssign(RoleHandler)` 含 Manager）；指派 PM 仍归 PMO
  （`assign()`）、分配 TH 仍归 CTO，均不含 Manager。
- **自动作废**：把被交付的 BH 移出项目（`PUT /api/projects/{id}/members` 的 `remove`）时，同一事务清掉 `manager_id`，
  `member_removed` 事件的 detail 带 `manager: true`。视图侧 `managerOf`（`intake_store.go`）同口径兜底：`manager_id` 指向的人
  已不在项目里或不再是 BH 时按没有交付报空（`ManagerID` / `ManagerName` 为空）。`loadCaps` 本身只认 `manager_id` 不查成员表，
  项目外的人挂不上管理权靠的是移出成员时清列这一步。

### 23.2 事件、通知与界面

- 新事件两种：`project_transferred`（detail：`user`、`userId` = 被交付的 BH，`by` = 交付人显示名）与 `project_taken_back`
  （detail：`user`、`userId` = 被收回者）。时间线写成「{PM} 把项目交给 {BH} 管理」「{PM} 收回了 {BH} 的管理」
  （`activity-tab.tsx`）。
- 通知发给被交付 / 被收回的人本人；`dedupe_key` 带上事件类型（`manager:transferred:{project}:{user}:{时间}` /
  `manager:taken_back:…`），同一秒内先交再收，两种通知不会互相顶掉。
- 界面痕迹：项目页头「由 {BH} 管理」徽章（被交付的 BH 看到的是「由你代管」与一句「这个项目由 {主负责 PM} 交给你管理」）；
  成员与阶段轨上该 BH 的名片带「代管」小徽标；流程项目卡片副标题「… · 由 {BH} 代管 · …」。入口是项目页头「交给 BH 管理」
  （弹层只列项目里的 BH，一人一颗「交给 TA」；项目还没有 BH 时提示先去添加成员）与「收回」（再确认一次，说明对方会收到通知）。
- 工作台：`progressInput.leadMine()`（`backend/progress.go`）把主负责 PM 手上的事也算被交付 BH 的——承接的节点原因、线上化方案
  等「等我推进」的单元，以及「今天要做的」「需要关注」两组，都按 PM 的口径把这个项目列给 TA（前端 `iAmPM` 把
  `can.isManager` 与 PM 并列）。

### 23.3 已知限制

- 后台催办（`backend/notify.go`）仍只认 PM：项目「没动静」的每日提醒、节点原因超时的第 5 天提醒都发给主负责 PM（或全体 PM），
  不发给被交付的 BH；交付后 TA 靠站内即时通知与工作台感知，收不到这类后台催办。
- 一次只有一位 BH 在管：再交一次即换人，旧的管理权随之消失；交付只放大该 BH 在本项目的权力，不改变谁有权交付与收回。

---

## 24. 节点台账：PM 接手后的流程重做（2026-12-16）

**起因**：用户要求把 PM 接手后的流程整个重做。项目的目的是识别出线下节点、无法实现移动端的节点、系统不互通的节点各自的
**原因与具体解决办法**，并区分**总行解决 / 分行解决**。第 5 节的七阶段六关卡、第 21 节的 PMO 终审对新项目都不再适用。
界面稿 `design/liquid-glass/node-ledger.html`（`#a` 项目页台账、`#b` 节点详情、`#c` PMO 总览）。

### 24.1 用户明确给的规则

- **新立的项目没有任何阶段和关卡**（G1–G6 都没有），也**没有 PMO 终审**。项目只有一串状态：
  待初析 → 待指派 → PM 分析中 → CTO 评估中（需要时）→ 推进中 → 待 PMO 确认 → 已完成。
- PM 提交分析后：需要 CTO 的，评估通过即进入推进中；不需要的，提交后直接进入推进中。PMO 只在最后做一次**最终确认**。
- 推进以**节点**为单位，每个问题节点一行台账，分两条轨道（见 24.3），每次改状态必填一句说明。
- **PM 分析分先后两步**（2026-12-17 用户追加：「确定推进后，先进行原因分析，分析完成后才能进行实施方案的录入，同时可以选择总行实施还是分行实施」）：
  ① **原因分析**——每个问题节点都要写「之前是什么原因造成的」，**系统不互通的节点也要写**（这一条只对台账模式，存量项目照旧不写），
  可交由一位 BH 写；流程是否完整也归在这一步。② **实施方案**——原因全部写完后才解锁，每个节点录怎么线上化、选总行 / 分行实施、
  定结束日、总行节点选负责人。原因没写齐时，带实施方案字段的请求整笔 400「先完成原因分析，才能录入实施方案」、不落库；
  原因后来被清空时已写的实施方案保留但不可改，补回即恢复。「确定推进」= PMO 指派 PM。
- **节点交给谁做**（2026-12-17 用户追加：「PM 可以指定每一个节点是自己接管还是 BH 接管，如果选择 BH 接管，那确定分行还是总行实施由 BH 选择，
  相关节点原因及解决方案也由 BH 填写，PM 只负责监控」）：原因分析里 PM 对每个节点二选一——**PM 自己接管**（照旧 PM 填原因与实施方案）
  或**交给一位 BH 接管**（必须是本项目的 BH）。交给 BH 的节点，原因、怎么线上化、总行 / 分行实施、结束日全由这位 BH 填，写完**不用 PM 确认**；
  进入推进后这位 BH 就是该节点的负责人（分行节点也一样），移交测试之后有权改状态（分行节点的待开发 / 开发中仍只能 CTO 改）。PM 一方、CTO、管理员对交给 BH 的节点**只读**，要改先「收回」
  （台账模式随时可收回，BH 写过的内容原样留下、收回后归 PM 改）。「确定推进」仍只由 PM 点。
  存量（七阶段）项目没有接管：被交由的 BH 仍只能写原因，写完仍要 PM 确认。
- **每个节点必须有结束日**，缺一个不能提交分析；往后改必须写原因；新日期超过项目目标完成日时只有 PM 一方、CTO、管理员能改。
- 按结束日自动分级（24.4），分级对应不同的提醒对象与频率（24.5）。
- **没有人工定期汇报**：进度由节点状态自动汇总，PMO 随时能看每条流程的进度。台账项目不出现简报、周报、阶段逾期、评审积压。
- 全部节点处理完后**自动**切到「待 PMO 确认」；PMO 通过即完成，退回时可以点名节点退回上一个状态。
- 存量项目（模板快照里还有多个阶段或关卡的）完全不受影响，照旧走第 5、21 节的流程。

### 24.2 新旧模式的判定与默认模板

- **台账模式** = 项目的模板快照满足「恰好一个阶段、标识 `intake`、没有关卡」（`pr.ledger()`）。
- 内置默认模板改为单阶段「分析定责」。启动时 `ensureStageTemplates`：表为空写入新默认；表内容与**旧的七阶段内置默认逐项一致**
  （从未被改过）时整体替换为新默认；管理员改过的任何模板都不动。管理员仍可在后台配出多阶段带关卡的模板（新立的项目就是存量模式）。
- 升级前立项、没有模板快照的老项目，`parseTemplate` 与存量迁移一律回退**旧七阶段**，因此升级对它们零影响（有迁移测试）。
- 数据表示：「推进中」= 唯一阶段 `approved` 且写了 `intake_passed_at`，项目 active、`completion_status` 为空；
  「待 PMO 确认」复用 `completion_status = pending` 与「PMO 核准完成」机制；「已完成」= 核准通过。To-Be 基线快照在进入推进中时留，
  已发布版本在最终确认通过时留。

**存量项目的自动迁移（2026-12-17 用户先要求「旧的数据也要迁移到新的模板上」，当天稍后要求「数据要完成全量向新模板迁移」）**：
启动时 `MigrateProjectsToLedger`（`backend/store_project.go`，排在 `EnsureProjects` 之后）把**还停在第一阶段的旧模板项目全部**迁到台账模式。
条件（全部满足）：`current_stage = 1` 且第一阶段是 pending / in_progress / in_review、`intake_passed_at` 为空、`final_status` 为空、
`completion_status` 为空或「已核准」（项目状态不限：在途、已完成、已搁置都迁）、没有 To-Be / 已发布版本、没有 `project_migrated_to_ledger`
事件，且模板快照与**旧的七阶段内置默认形状一致**（seq / key / name / gate / reviewerRole / mode；没有模板快照的更老项目按旧默认算；
只改过交付物名或任务清单的也算未定制）。迁移内容：模板换成单阶段「分析定责」；删 `project_stages` 里 seq > 1 的行（第一阶段的行原样不动）；
删后面阶段未动过的 required 交付物及其 `work_item_links`——**上面挂了评论的那几条留着不删**（评论不动）；
写事件 `project_migrated_to_ledger`（时间线里是「项目已迁到节点台账（原 7 个阶段）」）。项目状态、初析、主负责 PM 与成员、
`intake_node_plans`、`intake_lines`、**第一阶段待表决的评审单**（G1 由 CTO 表决，正是台账模式「CTO 评估中」用的同一张单，迁完 CTO
补上逐节点结论即可通过）、评论、自定义工作项、第一阶段的工作项、As-Is 快照全部保留。
仍然不迁的只有两类（2026-12-17 上线时生产库里都没有）：已经进到后面阶段的项目（进度落在后面的阶段，迁过去会丢进度）、
模板快照被管理员定制过的项目。单个项目失败只记一条 WARN 并跳过，不影响启动与其他项目；已迁的不会再迁。
迁过去之后不互通节点的原因按新规则成为缺项，要 PM 补写；旧项目没有逐节点的结束日，进入推进中后由 PM 在台账里补。
2026-12-17 上线时的实际情况：生产 30 个项目里 28 个此前已迁，这次补迁剩下的 2 个（1 个第一阶段在评审中、1 个已完成）。

### 24.3 节点台账

台账扩展现有的 `intake_node_plans`（按 node_key 去重的那份），没有另建节点表。加列：`owner_id`（总行节点的负责人 BH，空 = PM 兼管）、
`state`（空 = 未进台账）、`state_note`、`state_at`、`state_by`；**结束日沿用 `due_date` 列**（分析阶段它就是这个节点的截止日）。

| 轨道 | 状态串 | 可退回 |
|---|---|---|
| 总行解决 | `pending_start` 待启动 → `running` 推进中 → `resolved` 已解决待确认 → `closed` 已关闭 | resolved → running |
| 分行解决 | `pending_dev` 待开发 → `developing` 开发中 → `handed_test` 已移交测试 → `testing` 测试中 → `ready_online` 测试通过待上线 → `online` 已上线 | testing → developing；online → testing；testing / ready_online ⇄ `paused_online` 暂不上线 |

- 合法迁移只由 `backend/ledger.go` 的 `nodeTransitions` 一张表定义，非法一律 400。
- **谁改**（2026-12-17 用户明确「待开发只能 CTO 推进；CTO 不该能推进总行，BH 不该能推进待开发」）：分行节点在已移交测试之前
  （待开发 / 开发中）**只能 CTO** 改，交给 BH 接管的也一样；移交之后由节点负责人（交给 BH 接管时就是接管人）与 PM 一方
  （PM 与被整体交付的 BH，见第 23 节）改，CTO 不再插手。总行节点由该节点的负责人 BH、PM 一方改，**CTO 不能改**。
  管理员始终可以；PMO 不能改节点，只做最终确认。服务端逐请求校验（`canChangeNodeState`）。
- **负责人**：进入推进中建档时，交给 BH 接管的节点 `owner_id` = 接管人（`assignee_id`，总行与分行同理）；没接管的分行节点的「负责人」是
  **CTO 岗位**而不是某个人（`owner_id` 留空），提醒发给全体 CTO；没接管的总行节点是分析时指定的 BH（空 = PM 兼管）。
  台账里对分行节点换负责人仍会 400（要换人得在承接里改交由）。
- 改状态、改结束日、改负责人都写 `events`（`node_state_changed` / `node_due_changed` / `node_owner_changed`，建档时 `node_ledger_created`），
  另有 `ledger_running`（进入推进中）、`ledger_confirm_pending`（全部节点处理完）。台账视图的 `history[]` 由事件按 nodeKey 归并。
- **确认锁定**：进入待 PMO 确认后，节点的状态 / 结束日 / 负责人全部锁定，直到 PMO 通过或退回。退回点名只认 已关闭 → 已解决待确认、
  已上线 → 测试中，其余点名忽略不报错；退回的节点重新关闭 / 上线后会再次自动进入待确认。
- 「暂不上线」算「处理完」，可以带着它进入待确认，由 PMO 判断；不计入完成数。

### 24.4 结束日分级

只对**在办**的节点计时：总行的 `running` / `resolved`，分行的 `developing` / `handed_test` / `testing` / `ready_online`。
待启动 / 待开发是 `not_started`（未开始），已关闭 / 已上线 / 暂不上线是 `none`（不计时，**不能再改结束日**）。

| 等级 | 条件（默认阈值） | 样式 |
|---|---|---|
| `normal` 正常 | 还剩 7 天以上 | 灰 |
| `due_soon` 临期 | 还剩 0–6 天 | 黄 |
| `overdue_1` 逾期一级 | 逾期 1–3 天 | 橙 |
| `overdue_2` 逾期二级 | 逾期 4–6 天 | 浅红 |
| `overdue_3` 逾期三级 | 逾期 7 天及以上 | 深红实底带红边 |

阈值集中在 `defaultLedgerThresholds()`（7 / 3 / 6 / 7），存在 `app_settings` 表里，由后台「逾期分级设置」改（`GET/PUT /api/admin/settings`，
仅管理员，即时生效）。「逾期 7 天归三级」是按界面稿的实例定的——用户原话「二级 4–7 天、三级 7 天以上」在 7 天处重叠。

### 24.5 提醒

| 等级 | 通知谁 | 频率 |
|---|---|---|
| 临期 | 节点负责人 | 进入时一次 |
| 逾期一级 | 负责人 + PM | 进入时一次 |
| 逾期二级 | 负责人 + PM + 全体 CTO | 每天一次 |
| 逾期三级 | 上面全部 + PMO（没有 PMO 时管理员兜底） | 每天一次 |

节点关闭 / 上线后停止。台账项目不再产生阶段逾期、简报到期、评审积压、终审积压这四类旧提醒（有测试保证）；
「没动静」的每日提醒仍会对台账项目发（属于第 22 节的推进监控）。

### 24.6 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects/{id}/ledger` | 台账完整视图：`phase`（`intake` / `running` / `confirm` / `done`）、`projectDue`、`summary`、`nodes[]`、`can`。存量项目 404，前端据此判定新旧模式 |
| POST | `/api/projects/{id}/ledger/state` | `{line,key,to,note}`；note 必填；响应带 `autoConfirmed`（这次改动使项目自动进入待确认） |
| PUT | `/api/projects/{id}/ledger/due` | `{line,key,dueDate,reason}`；往后改必须写原因；超过项目目标完成日时负责人 403 |
| PUT | `/api/projects/{id}/ledger/owner` | `{line,key,ownerId}`（空串 = 收回，PM 兼管）；只能给项目里的 BH |
| POST | `/api/projects/{id}/chart/confirm` | PM 确认流程图没问题（2026-12-18）：把当前流程定义存成 As-Is 基线（与现有基线一致时不重复存），记 `chart_confirmed` 事件并自此锁定流程图；项目视图带 `chartConfirmed` 与 `can.confirmChart` |
| GET/PUT | `/api/admin/settings` | 四个分级阈值，可只传部分字段 |

既有接口的变化：`PUT …/intake/solution` 的 `nodes[]` 多了 `ownerId`，`dueDate` 成为台账模式的提交必填项（`missing[]` 多一类
「「节点名」的结束日」，不互通节点的原因也算缺项）；`GET …/intake` 多 `analysisStep`（`reason` / `plan`）、`reasonsComplete`、`reasonsLeft`；`POST …/reviews` 在台账模式下要么起 CTO 评估、要么 `{skipped:true}` 直接进入推进中；`POST …/completion`
的 reject 可带 `nodes:[{line,key}]`；`GET /api/projects` 每项带 `progress.ledger` 摘要并支持 `?progress=ledger_overdue`；
`GET /api/overview?full=1` 多 `ledger` 节（`projects` / `steps[]` 七步状态轨各「N 条流程 · M 个任务」，
2026-12-17 大屏重做时加、当天稍后补任务数与 PM 负载：在分析的按待初析 / 待指派 / PM 分析中 / CTO 评估中细分，
任务按问题节点算——分析中的按诊断数计、推进中的按全部节点计（`nodeStates[]` 是推进中节点按台账状态的拆分，
合计 = 推进中的任务数）、待确认与已完成的按已处理完计 / `nodes[]` 临期与逾期的节点卡片 / `rows[]` 每条流程的进度行
（带 `minRemainDays` 最紧在办节点还剩几天、`overdue1/2/3` 逾期逐级计数、`cells[]` 全部节点的矩阵格
`{state, grade}`——按节点在流程里的先后（步骤序号 → 路径）排，二次重做的矩阵墙用），只收已进入推进中与待确认的 /
`pmLoad[]` PM 负载（主负责 PM 与整体交付的代管人按人头，每条流程只记一个人：流程数、在办节点、逾期、等确认、最紧剩余，
从重到轻排）。这份聚合批量化：固定 8 条查询与项目数无关（As-Is 基线 / 台账列 / PM 成员 / 最近事件 / 节点状态事件
首末时间各一条批量），几百条流程不再放大成上千条小查询。2026-12-23 大屏扩充再加 `flows[]`：全部在途台账流程
一条一行（六步都在，不只推进中 / 待确认），带所在步 `step` 与 `stepDays`（这步停了几天）、`runDays`（「推进中」
总共几天）与带停留天数的 `cells[]`，时间口径见 24.11）。
台账项目调用 `intake/final`、`stages/{seq}/enter|skip`、`status:"done"` 都是 400。

台账项目的 `progress`：单元换成节点（`ledger:<nodeKey>`），已解决待确认 / 已移交测试的节点是 `wait`；项目级状态不按阶段截止日算，
理由句是「逾期 N 个节点，最长 Y 天」或「等 PM 确认 N 个节点」，`lateDays` = 最长逾期天数。

### 24.7 界面

| 位置 | 台账模式下的样子 |
|---|---|
| 项目页 | 顶部六格状态轨（取代阶段轨）；标签为 承接 / 节点台账 / 概览 / 计划 / 流程 / 动态，「评审」收起；推进中与待确认默认落在节点台账 |
| 承接（分析页） | 分两步：① 原因分析卡（全部问题节点含不互通，流程是否完整在内）→ ② 实施方案卡（原因写齐才解锁；锁定时整卡降透明禁用并给「去写原因」）；每节点 结束日（必填）与 负责人（PM 自己接管的总行节点；交给 BH 的显示「由 ×× 推进」）；没有管理权的 BH 在只读视图里对自己接管的节点能写原因与实施方案；提交后不再出现「等待 PMO 终审」。存量项目仍是四问并列 |
| 节点台账 | 系统汇总条（已关闭或上线 X / 共 N、两组计数、三类节点剩余数、分级图例）、筛选 全部 / 逾期 / 临期 / 等我处理、分行在上总行在下的两组表，每行一个主操作；待确认时是最终确认面板 |
| 节点详情抽屉 | 原因、解决办法、负责人（可改）、状态串与迁移按钮、结束日与改结束日表单、状态轨迹。直达 `/projects/{id}?tab=ledger&node=<nodeKey>` |
| 流程项目 | 卡片是系统汇总句，色条按最严重等级；筛选多「有逾期节点」；视图开关多「进度总览」 |
| 进度总览 | `/projects?view=overview`：要盯的节点按四个等级分列 + 各流程进度表（界面稿屏 C） |
| 工作台 | PMO：「待我最终确认」；PM / 被交付的 BH：「等我推进的节点」「等我确认的节点」；CTO、BH 各看自己手上的节点 |
| 大屏 | 二次重做为深色科技风 + 节点矩阵墙（2026-12-17 晚，`/monitor`，方向回到 `monitor-screen.html`；深色只活在本页 `.monitor-dark` 作用域）：顶栏（实时徽标 / 大时钟 / 全屏）；KPI 条（流程总数附任务总数 / 逾期节点红块附最久逾期 / 临期 / 等 PMO 最终确认 / 已完成）；左栏「流程停在哪一步」七步竖排（推进中常驻展开 nodeStates 拆分）+「PM 负载」；主区**在途流程墙**——2026-12-23 起每条在途流程一行（不只推进中 / 待确认，见 24.11）：步牌写停在哪一步、停了几天，推进中 / 待确认的每个问题节点一格文案格（`ledger.flows[].cells`，颜色 = 状态 / 分级：未开始空心、在办青 / 靛蓝、等确认琥珀角标、办结实心暗绿 + 「N 天完成」、暂不上线斜纹、逾期红底逐级加重、临期琥珀，格内写状态与停留天数），行头给「推进 N 天」，行尾给逾期 / 临期 / 最紧计数；排序逾期三级→二级→一级→临期→停得久的在前，放不下按屏自动翻页（第一屏永远最要紧，右上角细页码）；底部图例 + 最新动态跑马灯 + 口径。数据来自 `GET /api/overview?full=1` 的 `ledger` 节，每 30 秒刷新，失败亮「刷新失败」并保留旧数据 |
| 后台 | 阶段模板页标明当前是台账模式；「逾期分级设置」 |
| 导出 | 报告的「阶段与关卡」换成「节点台账」，不输出简报节；清单 CSV 末尾加「节点完成」「节点逾期」两列；JSON 多 `ledger` |

### 24.8 实现时定下来的（用户没有逐条确认）

- 逾期 7 天归三级（24.4）；临期是还剩 0–6 天。
- 没交给 BH 接管的分行节点，负责人是 CTO 岗位而非具体人；历史记录复用 `events`，不建新表。
- 接管相关（2026-12-17，四条都是我给的建议、用户选的）：接管节点的原因不用 PM 确认；结束日与推进负责人都由接管人定；
  PM 要改先收回；「确定推进」仍只由 PM 点。另外两处顺手改的：台账模式里没点过「总行实施」按钮的节点，推进单元「实施方式」按已选总行算
  （界面上总行本来就是默认选中；存量项目仍按「没选就是没做」）；台账模式多一条推进单元「节点结束日」。
- 已经在推进中的存量台账项目不会补写 `owner_id`（只在建档时写），升级前交给 BH 写过原因的节点仍按原来的负责人走。
- 状态取值用英文蛇形，接口同时给中文 `stateLabel`。
- CTO 评估在台账模式下按「或签」（模板阶段没有评审人，`reviewRulesAt` 固定为 CTO 或签），表决只认 CTO。
- 自动进入待确认的申请人为空（系统提交），PM 手工 `status:"done"` 对台账项目 400。
- 两步走的实现判断：台账模式下收回「交由」不再连带清结束日（结束日属于实施方案）；原因行拿掉了「几号前写完」（它和结束日写同一列）；
  锁定用降透明 + 禁用而不是隐藏，让人看得到第二步要填什么；原因从全齐变回不齐时实施方案保留不删。
- 前端：PMO 进度总览做成流程项目页的视图开关而不是新开导航；台账项目的「评审」标签整体收起；行内「推进」只给前进的第一个目标，
  退回与暂不上线只在抽屉里给；退回确认时前端要求至少勾选一个节点（后端允许不点名直接退回）。
- 分级图例与抽屉里的区间说明按默认阈值 7 / 3 / 6 / 7 写死；后台改了阈值后分级是对的，但说明文字不会跟着变。
- 工作台的节点行逐个项目拉台账视图，上限 12 条；大屏的台账聚合在 2026-12-17 大屏重做时批量化（2026-12-23 起固定 8 条查询与项目数无关），工作台那处仍是逐项目拉取。

### 24.9 已知限制

- 台账项目仍会收到「没动静」的每日提醒（见 24.5），如不想要一行即可排除。
- 逾期天数按数据库 / 服务器本地日期算，非东八区部署时边界会偏移几小时（与既有逾期提醒同一限制）。
- `docs/manuals/pm/` 的 PM 操作手册是按旧流程写的，没有随这次改动更新；`design/liquid-glass/index.html` 画廊没有收录 `node-ledger.html`。
### 24.10 流程图先确认再锁定（2026-12-18，用户选的方案一）

- PM 被指派后，承接的第一步是看流程图：有问题先改（这时还能改），没问题点「流程图没问题，开始分析」。确认之前原因与方案写不了、也提交不了评估。
- 确认之后流程图锁定——节点清单、原因、方案都取自确认那一刻的流程图。之后任何人改流程图的步骤都会被拒（409，提示联系 PMO），改名、改申报人不受影响；
  前端的流程图编辑入口一并隐藏。要改锁定的流程图得走「变更」流程，**尚未实现**。
- 存量项目按数据补记（启动时跑，幂等）：已经写过原因的视为已确认并直接锁定，不打扰正在进行的人；没写过原因的要 PM 先确认。
- 非台账模式（存量七阶段）不走这一步，恒为已确认。

实现时定下来的（用户没有逐条确认）：确认人是 PM 一方（主负责 PM、被整体交付管理的 BH）与管理员，CTO 不能确认；锁定对所有人生效，PMO 也不能直接改；
项目完成或搁置后不能再确认；分析提交之后（离开第一阶段）也不能再确认。

- 未验证：三群机器人的报文仍没有在真实企业微信 / 钉钉 / 飞书上试过（第 19 节的原有限制）。

### 24.11 大屏在途全上墙与停留时间口径（2026-12-23）

用户要求「监控大屏要滚动展示每个需求流转到的节点，以及停留时间。针对推进中的要显示每个节点推进状态」。矩阵墙从
「只收推进中 / 待确认」扩为**全部在途的台账流程一条一行**（待初析 / 待指派 / PM 分析中 / CTO 评估中 / 推进中 /
待 PMO 确认六步都在，已完成 / 已搁置 / 已取消不上墙），每行写明现在停在哪一步（步牌）与「在这步停了 N 天」；
推进中 / 待确认的每格节点带时间。数据来自 `GET /api/overview?full=1` 的 **`ledger.flows[]`**（新字段，与
`ledger.rows[]` 并存——rows 口径不变、PMO 进度总览继续用；flows 每条带 `step / stepLabel / stepDays / runDays /
total / done / overdue1/2/3 / dueSoon / awaitingPm / maxOverdueDays / minRemainDays / cells[]`，分析中的流程
`cells` 为空，墙上以「分析中 · 已诊断 N 个问题节点」代替格子）。聚合仍批量化：固定 8 条查询（主查询一条 +
As-Is 基线 / 台账列 / PM 成员 / 最近进展事件 / 节点状态事件首末时间五条批量 + 阈值与用户名各一条），约 100 条
流程实测 ~0.16 s，与重做前的 ~0.15 s 同一量级。

**墙上每种时间的定义、数据来源与回落**（整天按服务器本地日期算，`dayDiff`；推不出就不显示数字，不编数）：

| 时间 | 定义 | 数据来源（主 → 回落） | 推不出的情形 |
|---|---|---|---|
| 行的 `stepDays`（这步停了 N 天） | 待初析 = 立项起；待指派 = 初析完成起；PM 分析中 = 现任最早一位 PM 到项目起；CTO 评估中 = 最近一轮评审提交起；推进中 = 进入推进中（`intake_passed_at`）起；待确认 = 转待确认（`completion_requested_at`）起 | `projects.created_at` / `triage_done_at` / `project_members.created_at`（现任最早一位 PM）/ `gate_reviews.submitted_at`（当前阶段最近一轮）/ `intake_passed_at` / `completion_requested_at` | 起点列为空时 `stepDays = -1`，墙上只显示步名。正常业务路径都会写这些列，理论上是死代码兜底 |
| 行的 `runDays`（「推进中」总共 N 天） | 推进中 = 进入推进中至今；待确认 = 从进入推进中到转待确认的全程；其余步不适用（-1） | `intake_passed_at` →（待确认的终点）`completion_requested_at` | `intake_passed_at` 为空时 -1 不显示。台账模式进推进中只有 `enterLedgerRunningTx` 一条路、必写该列 |
| 在办格的 `days`（`daysKind=state`，在当前状态停了 N 天） | 节点当前状态的停留天数：待启动 N 天 / 开发中 12 天 / 等 PM 确认 3 天 | `intake_node_plans.state_at`（每次状态变更都写，见 `changeNodeStateTx` / `rollbackLedgerNodesTx`）→ 该节点最近一次 `node_state_changed` 事件 → （待启动 / 待开发这两个初始状态）`intake_passed_at`（建档同笔写入，同一时刻） | 三处都拿不到时 -1。状态存在而 `state_at` 为空只可能是绕过应用直接改库，属数据异常 |
| 办结格的 `days`（`daysKind=done`，从上台账到办结共 N 天） | 已关闭 / 已上线 / 暂不上线的节点，从建档（进入推进中建立台账那一刻）到办结的总天数，含待启动 / 待开发的等待 | 起点 = 该节点最早一条台账事件（`node_ledger_created` / `node_state_changed` 的 `min(created_at)`，一条批量查询）→ `intake_passed_at`；终点 = `state_at` → 最近一次台账事件 | 两头有一头拿不到时 -1，格内只写状态不写天数。台账 2026-12-16 上线以来的节点建档即写事件，正常都有 |
| 「停得久」的颜色 | **没有做**：库里没有「节点预期天数」这种口径（只有按结束日算的逾期分级阈值，那与状态停留是两回事），按要求不发明阈值——逾期仍按结束日红底逐级加重，其余时间只用数字说话 | — | — |

排序（前端 `matrix.tsx` 的 `severity`）：逾期三级多 → 二级 → 一级 → 临期多 → 在当前步停得久的在前，同序按流程名；
自动翻页第一屏永远是最要紧的。一屏行数：1920×1080 约 19–21 行（行高 28px，比纯色格的 29 行少，是给格内文字
让路的有意取舍——状态与时间读得清优先），1280×800 约 8–9 行，放不下自动翻页。

一行里的节点格**固定排成一行**（`matrix.tsx` 的 `.mcells`，2026-12-23 修复：原先格子容器 `flex-wrap` 在窄屏上
放不下会把格子折成竖排，左边空一大块、行被撑高）：格子按节点先后从左到右，任何屏宽都不折行、不竖排，行高不变。
格子随内容占宽、随余量伸展（`flex: 1 1 auto`），空间不够时整行格子按一条**让路链**压缩：状态文字（`.mc-t`，
收缩权重 9999）先截、时间里的修饰字「停 / 天完成」（`.mc-t2`，权重 50）再截，天数（`.mc-d`）**永不收缩**——
既保住「时间数字优先」，也避免收缩算法的亚像素损失把「13」截成「1…」误读；全部省略号截断，悬停 title 有全文。
6 格起用更紧的间距 / 内边距 / 字距（`.mcells-dense`）。行的列模板在 CSS（`.mrow`）：<1600 视口把流程名列
（`minmax(150px, 218px)` → `minmax(110px, 150px)`，名字自带省略号与 title）和列距让给节点格；右列计数列
`minmax(164px, 188px)`（计数右对齐不变）；待 PMO 确认的行没有右列计数，节点格延伸到行尾。效果：1920×1080 下
5 个节点以内的状态与天数完整可读（「待 PMO 确认 停 1 天」「已关闭 18 天完成」都不截），1600×900 待确认行仍全显、
推进行只截状态；1280×800 下 8 个节点也保持一行、顺序正确，天数一个不截（只截状态与「停 / 天完成」字样）。

存量与迁移：不写库改任何存量。节点时间全部来自状态变更时写下的 `state_at` 与台账事件——这两样都是台账上线
（2026-12-16）起每次变更必写的，因此「今后写入的数据一定能算」不靠新字段；分析各步的起点列（立项 / 初析完成 /
PM 到岗 / 评审提交）从需求承接上线起就有。唯一算不出的场景是绕过应用直接改库造成的空 `state_at`，按上表回落。

---

## 25. 管理员只管数据，不当流程节点上的经办人（2026-12-23）

**起因**：用户反馈「目前 admin，会接到各个流程在不同节点的通知，比如『请你提交承接方案』。admin 只是可以修改数据，
不应该被归入到任何流程节点中。」此前的多处收件人计算把系统管理员当成各节点的兜底经办：评审人缺位时直接把管理员
列进评审名单（`reviewersForTx`）、「请你终审 / 请你最终确认 / 待你核准」都抄送管理员、工作台的「待我初析指派 /
待我终审 / 待我最终确认 / 待我核准完成」把 `me.role === "admin"` 与 PMO 岗位并列。本节定下并落实这条规则：

> 管理员身份只带来「能改数据」的权限（`caps.manage`、`caps.triage()`、`caps.finalReview()`、`caps.assign()`、
> `caps.canReview()` 等一律不动），不因为身份被当成任何流程节点的动作对象——凡是以「请你 / 等你 / 待你」的动作
> 口吻发给经办人的通知、提醒与待办，都不再算到纯管理员头上；同一账号若兼了岗位（CTO / PMO）或项目成员
> （PM / BH / TH），按那个身份收到的东西原样保留。

### 25.1 改动点（收件人与待办的生成，权限不动）

- **评审人缺位不再拿管理员兜底**（`backend/reviews.go` 的 `reviewersForTx`）：CTO 关卡 = 全部 CTO 岗位用户、
  经办关卡 = 项目内经办成员，都为空时提交被拦下并说清去哪配人（400「找不到可以评审的人，请先在用户管理里设置
  CTO 岗位」/「请先在项目成员里添加经办」）。管理员不再被写进 `gate_reviewers`、不再收「请你评审 / 请你评估」；
  评审卡住时管理员仍可在项目页直接裁决（`decideReviewTx` 的管理员裁决与补票走 `caps.canReview`，原样保留）。
- **「待我评审」只列与我有关系的**（`myPendingReviews`）：本轮名单里的评审人，或以岗位身份有权表决的
  （CTO 关卡 × CTO 岗位、经办关卡 × 项目经办），不再把全部待决评审喂给管理员。
- **终审待办只发 PMO 岗位**（`backend/intake_review.go` 的 `awaitFinalTx` / `awaitFinalWithoutReviewTx`）：
  `intake_final_pending`「请你终审」不再抄送管理员；系统里还没有 PMO 岗位时这条不发（下面的监督知会仍在）。
- **台账最终确认只发 PMO 岗位**（`backend/ledger_store.go` 的 `maybeAutoConfirmTx`）：`ledger_confirm_pending`
  「请你最终确认」不再抄送管理员。
- **完成核准只发 PMO 岗位**（`backend/projects.go` 的完成申请通知）：`completion_requested`「待你核准」不再抄送管理员。
- **前端工作台同一口径**（`frontend/lib/workbench.ts`、`frontend/lib/intake.ts`、`components/projects/workbench.tsx`、
  `components/projects/project-board.tsx`）：「待我初析指派」「待我终审」「待我最终确认」「待我核准完成」四组与
  流程项目页顶部的「N 个流程等你初级分析与指派 / 等你终审」横幅只认 PMO 岗位（`jobRole === "viewer"`），
  `needsMyFinal` / `needsMyTriage` 去掉 `me.role === "admin"`。项目页里的按钮与行动引导不改——那是管理员
  「能改数据」的入口（代行终审、代做初析、核准完成、确认流程图等权限原样保留，徽章仍写「管理员代行」）。

### 25.2 保留的知会与兜底（有意监督，不是当成经办人）

下列各处的文案是陈述状态、不是动作指派，代码注释也写明「知会 / 兜底」，按本节规则保留：

| 位置 | 通知 | 文案 | 收件人 |
|---|---|---|---|
| `backend/notify.go` `scanReviewAging` | `review_aging` | 「…的 G1 已等待超过 3 天」 | 还没投票的评审人 + 管理员（独立幂等键 `review_aging_admin`） |
| `backend/notify.go` `scanFinalAging` | `intake_final_aging` | 「…的技术可行性评估已通过超过 3 天，等待 PMO 终审」 | PMO + 管理员 |
| `backend/notify.go` `scanSupportAging` | `cto_support_aging` | 「…的 CTO 协助请求已经 N 天没人响应」 | 全部 CTO（没有 CTO 岗位时管理员兜底） |
| `backend/main.go` 新流程提交 | `project_created` | 「新流程…已提交，等待初级分析与指派 PM」 | PMO + 管理员（管理员始终知会） |
| `backend/intake_http.go` CTO 协助 | `cto_support_requested/withdrawn` | 「…申请 CTO 协助：…」 | 全部 CTO（没有 CTO 岗位时管理员兜底） |
| `backend/ledger_store.go` `scanLedgerNodes` | `node_overdue` 三级 | 「…的节点…已逾期 N 天，请尽快过问」 | 负责人 + PM + CTO + PMO（没有 PMO 岗位时管理员兜底） |

外部通知渠道（`backend/channels*.go`）按通知类型转发站内通知的内容，收件人计算只在写通知的这一处，
改了写入口径渠道推送自动跟着变，不用另改。

### 25.3 已知限制

- 存量数据不清：此前因为管理员身份写进 `notifications` 与 `gate_reviewers` 的行原样保留（管理员的通知页仍能看到
  与自己相关的历史；历史评审名单里挂着的管理员仍按「名单里的人」出现在待我评审）。需要清理的话得另写迁移，未做。
- 台账项目的「流程图等你确认」是 PM 一方的推进提醒；管理员能确认流程图（`mayConfirmChart`，权限保留）但没有
  以管理员身份产生的这条待办。
- 评审人缺位时提交从「能提交、管理员来评」变成「提交被拦下、提示先配岗位」——这是本节规则的直接结果：
  节点属于谁就找谁，系统不再悄悄把管理员塞进节点。

### 25.4 通知与待办文案里的岗位写中文（2026-12-23，同一天用户要求「将 PM 等翻译成对应的中文」）

站内通知、每日提醒、渠道推送和工作台「今天要做的」里提到的岗位一律写中文：PM → 项目经理、BH → 业务经办、
TH → 科技经办、PMO → 项目管理办公室、CTO → 首席技术官。例：「等待项目管理办公室终审」「首席技术官评估已通过，
进入推进中」「等待初级分析与指派项目经理」。涉及 `backend/intake_review.go`、`intake_http.go`、`main.go`、
`notify.go`、`reviews.go`、`projects.go` 的通知文案，以及 `backend/progress.go` 推进单元的 `Title` / `OwnerName`。

范围是通知与待办文案：页面、导出、时间线上的岗位显示名仍是 4.1 的英文缩写（2026-11-25 的要求），
`WaitingOn` 这类参与判断的岗位代码也没动。范围与「首席技术官」这个译名是我按最小改动取的，用户没有逐条确认。

## 26. PM 核实流程后分两条线：转 CTO 或流程优化（2026-12-25）

**起因**：用户要求改 PMO 指派之后的工作方案——仍是 PMO 分配项目，PM 核实工作流程是否正确；核实后判断流程里
有没有**分行自定义节点**，没有就提醒 PM 去提交流程优化并跟踪进度，有就转 CTO 走分行自行实施。需求经四轮问答定稿
（本节 26.1 的规则都是用户选定的），实现与实测同日完成。

### 26.1 用户定下的规则

- **PM 核实流程**取代 24.10 的「确认流程图没问题」：PM 在流程图上逐个标出哪些节点是分行自定义节点，每个写一句
  「为什么会有这个自定义节点」。不做自动识别，全靠 PM 判断。线下 / 系统不互通 / 不支持移动端三类问题节点照旧保留。
- PM 二选一提交（原为提交即锁定流程图；2026-12-28 起改为 PM 随时可改图，见 26.7）：**包含**分行自定义节点（至少标了 1 个、都写了原因）走「转 CTO」线；
  **不包含**（不能带任何已标节点）走「流程优化」线。只要有一个自定义节点，整条流程都转 CTO。
- **转 CTO 线**：PM 照旧两步走做初步分析（原因 → 怎么线上化 + 结束日），整条流程按分行实施，**不再选总行 / 分行**；
  提交后必走 CTO 评估，通过进入推进中的节点台账，所有节点都在「分行」一组，谁改状态沿用 24.3 的规则。
  分行自定义节点本身只做标记，不进节点台账。
- **流程优化线**：流程优化动议在**另一个系统**提交，本系统只登记与跟踪。三类节点在本系统里不写原因 / 方案 / 结束日。
  一条流程只有**一个**动议（名称、提交人、提交日期），之后在同一条动议上追加进度，状态三种：已提交 / 优化中 / 已完成，
  每条进度 = 状态 + 说明 + 时间 + 上报人。这条线不经过 CTO。
- 两条线都由 **PMO 最终确认**收尾；动议上报「已完成」后流程自动进入待 PMO 确认，PMO 退回则动议回到「优化中」。
- **提醒**：动议超过 7 天没有新进度（或已判断走优化线但 7 天还没登记动议）提醒 PM，之后每天一次，动议完成后停止。
- **改线**：进度结束前 PMO 与 PM 可以改线，已填的内容保留。
- 老项目也切到新流程；状态轨、工作台、通知、大屏、导出一起改。

### 26.2 新旧流程的判定（老项目行为不变）

- **新流程项目** = 台账模式且 `events` 里有 `branch_decided` 事件。台账项目立项时即写一条 branch 为空的
  `branch_decided`（`createProjectTx`），所以新立的项目从出生就走新流程。
- **老流程项目** = 台账模式但没有该事件：可选 CTO 评估、逐节点选总行 / 分行、「确认流程图」那一步等一切照旧。
  所有新约束只在 `newFlow` 为真时生效（各处由 `branchStateTx` 是否存在事件推出）。
- **启动补齐** `backfillBranchFlow`（幂等，排在 `backfillChartConfirmed` 之后）：只切还停在核实与分析段的存量台账项目
  ——第一阶段 pending / in_progress、项目进行中、没有完成申请、还没有 `branch_decided`。已写过原因 / 方案的原样保留。
  不打扰的照老流程走完：`completion_status` 非空、第一阶段已 approved、`current_stage > 1`、项目状态不是进行中；
  非台账项目完全不动。
  2026-12-25 用生产副本实测：30 个项目里 25 个切到新流程，4 个 CTO 评估中的与 1 个已完成的不动。
  **2026-12-28 用户改的口径**：第一阶段 in_review（已提交首席技术官评估）不再一律跳过，也切到新流程，
  按分析里选过的实施方式分两条：
  1. 有节点选了「分行实施」的，整体迁「转科技经办」线（custom）——这些节点登记为分行自定义标记，原因由系统
     自动填「原方案选择分行实施」（必填，不留给经理补）；全部问题节点的实施方式统一改成按分行（新流程不允许总行），
     原因 / 方案 / 结束日原样保留。**评估不重来**：评审单与已写的逐节点结论都留在原轮次上（新旧评审规则一致——
     台账模式的 CTO 评估都是「CTO 或签」、评审人都是 CTO 岗位，`reviewRulesAt` 运行时取值，无需迁移快照），
     custom 要求的结论范围更大（全部问题节点都要可行性结论），缺的由首席技术官在原轮次上补。
  2. 没有任何分行节点的，同样切到新流程但回到「核实」（phase=verify，branch 为空）——撤回这一轮评估、
     阶段回到进行中，等经理走三小步重新判断，已写的原因 / 方案保留；之后再提交评估是新的一轮。
  迁移写 `branch_decided` 带 `backfill:true, migrated:true, from:"review"`（迁 custom 的带 `nodes` 清单与 branch=custom，
  回核实的 branch 为空）。推进中 / 待确认 / 已完成 / 已搁置 / 已取消、以及已有 `branch_decided` 的项目一律不动；
  幂等依据不变——有事件即跳过，重复启动不重复写、不改已迁过的。
- **锁定点**：老流程项目的流程图锁在「确认流程图」这一刻（`chartLockedTx`）。新流程项目原先锁在「判断」，
  2026-12-28 起不再锁定，改按 26.7 的规则（PM 一方在核实 / 初步分析 / 科技经办评估中 / 流程优化四个环节可改）。
  判断时流程定义与 As-Is 基线不一致就另存一版。

### 26.3 数据、接口与事件

表（都随项目级联删除，`backend/branch.go` 的 `branchSchema`）：

| 表 | 内容 |
|---|---|
| `branch_custom_nodes` | 已标的分行自定义节点：`project_id` + `node_key` 主键、`reason`、`by`、`at`。节点名称读取时按流程图补（`nodeKeyNames`），图上找不到留空 |
| `project_motions` | 每项目至多一行：`name`、`submitter`（文本，可手填外部系统的人）、`submitted_at`（DATE）、`status`、`created_by`、`created_at`、`updated_at` |
| `motion_updates` | 动议进度：`status`、`note`、`at`、`by` |

节点键沿用 Diagnose 的同一套：主干与判断节点 `m:<长度>:<id>`、会签子步骤 `c:<主干序号>:…`、判断分支内步骤
`b:<判断节点键>:…`；会签主干本身不算节点（子步骤逐个算）。前端 `lib/intake.ts` 的 `verifyNodes` 逐字对齐这套算法。

| 方法 | 路径 | 说明 |
|---|---|---|
| PUT | `/api/projects/{id}/branch` | `{branch:"custom"\|"motion", nodes:[{key,reason}], note?}`；判断与改线同一接口。权限 PM 一方 / PMO 岗位 / 管理员；阶段进行中才能提交，评估中及之后 409。判断走优化线时清掉旧标记，`intake_node_plans` 任何改线都不动 |
| GET | `/api/projects/{id}/motion` | 动议视图：名称 / 提交人 / 提交日期 / 状态 / 进度（新到旧）/ `daysSinceUpdate` / `stale` 与 `can.edit`、`can.report`；不在优化线 404 |
| PUT | `/api/projects/{id}/motion` | `{name, submitter, submittedAt}` 登记或修改基本信息 |
| POST | `/api/projects/{id}/motion/progress` | `{status, note}`；上报「已完成」即自动进待 PMO 确认（`motionAutoConfirmTx`，并入 `ledger_confirm_pending` 待办） |

动议的写权限是 PM 一方与管理员，PMO、CTO、其他成员只读。既有接口的变化：`GET …/intake` 多 `newFlow` 与
`branch{decided, value, canDecide, customNodes[]}`，项目列表摘要素多 `newFlow`；新流程未判断时 `chartConfirmed` 为 false
（原因 / 方案写不了，`requireChartConfirmed` 拦）；`PUT …/intake/solution` 在 custom 分支忽略 `impl`（强制分行）、
在 motion 分支整笔 400；`POST …/reviews` 在 custom 分支必走 CTO、motion 分支 400；`intakeMissing` 在 motion 分支恒为空；
`POST …/completion` 的 reject 对动议项目把动议拨回「优化中」并记一条系统进度，带 `nodes` 点名 400；`POST …/chart/confirm`
对新流程项目 400。

环节 `phase` 新增 `verify`（PM 核实中）与 `motion`（流程优化中）。事件：`branch_decided`（判断带 branch / nodes，
改线再记一条带 `changed:true`，启动补齐的 branch 为空带 `backfill:true`）、`motion_registered`、`motion_progress`。
通知：判断走优化线时 `branch_decided` 提醒 PM 一方去另一个系统提动议；每日 `scanMotionStale` 产生 `motion_stale`
（幂等键分「没登记」与「没新进度」两个场景）；大屏 `ledger.steps[]` 由七步扩为九步（多「PM 核实中」「流程优化中」），
`ledger.flows[]` 里核实的停留起点是 PM 到岗、流程优化的起点是提交判断的时间。导出：报告加「分行自定义节点」
「流程优化动议」两小节，清单 CSV 末尾加「分行自定义节点数」「动议状态」两列，JSON 带 `branch` 与 `motion`。

### 26.4 界面

承接页按环节分岔（`components/projects/intake-newflow.tsx`）：`verify` 是「核实流程」卡——流程图上点选主干与判断节点
挂琥珀角标，会签子步骤与判断分支里的步骤在图下方的清单里勾选，每个已标节点一句原因；底部两个主按钮直接写后果
（「有分行自定义节点，转给科技经办」「没有分行自定义节点，去提交流程优化」），条件不满足时禁用并说清缺什么。
`custom` 的分析仍是两步，方案行不再有总行 / 分行与总行负责人；`motion` 是「流程优化」卡——没登记时是登记表单，
已登记显示动议信息、三步状态链、上报时间线与上报表单，stale 时显示「已 N 天没上报」，PMO 在同一张卡里做最终确认。
已定线后给「改线」入口。项目页状态轨改为七格（初析 → 指派 → PM 核实 → 流程优化 或 CTO 评估 → 推进中 → PMO 最终确认），
老流程项目仍显示原来的六步；工作台给 PM 加「待我核实流程」「流程优化」两组；收件箱与项目动态支持四种新事件。

### 26.5 实现时定下来的（用户没有逐条确认）

- 「老项目也切到新流程」的范围：只切停在核实与分析段的，推进中 / 待确认 / 已完成 / CTO 评估中的照老流程走完。
  这是实现前我提给用户的建议，用户回复「同意」时没有单独反对。
- 动议的提醒收件人是 PM 一方（主负责 PM 与被整体交付管理的 BH）；提交人与名称限 200 字，`submitted_at` 用 DATE。
- 判断 / 改线的门：阶段待开始（还没指派 PM）时任何人不能判断；评估中、推进中、待确认后不能改线——动议上报
  「已完成」进入待 PMO 确认后也不能改线，要改得等 PMO 退回。
- `PUT /branch` 只校验节点键的 `m:` / `c:` / `b:` 前缀与去重，不校验它是否还在当前流程图上（图上找不到的显示为
  「（流程图上已不存在的节点）」）。
- 流程优化线的项目不能申请 CTO 协助（400）；PMO 退回动议项目时不能点名节点。
- 大屏状态轨的九步顺序为：待初析 → 待指派 → PM 核实中 → 流程优化中 → PM 分析中 → CTO 评估中 → 推进中 → 待确认 → 已完成。

### 26.6 全站动效规范（2026-12-25，同日用户要求用 mengto/skills 的动效技能提升动效）

按 `animation-systems` 的规范给内部工具定了一套克制的动效，只为四件事服务：切换时有连续感、抽屉与弹层有来有去、
改了状态有确认反馈、把视线引到下一步。时长与缓动集中在 `frontend/app/globals.css` 的 CSS 变量，可复用变体在
`frontend/lib/motion.tsx`：悬停 150ms、状态切换 240ms、面板进入 420ms（上移 16px + 透明度）、退出 180ms（ease-in）、
改状态后的确认高亮 900ms；错峰每项 50ms、上限 8 项；缓动 `cubic-bezier(0.22, 1, 0.36, 1)`，不弹跳，只动 transform 与 opacity。
`MotionConfig reducedMotion="user"` 挂在根布局，系统「减弱动态效果」对全站动效生效（`prefers-reduced-motion` 下时长归零）。
应用位置：项目页标签切换、节点详情抽屉、表单弹层（`components/ui/dialog.tsx`，退出先播 180ms 再回调 onClose，
`onClose` 没有卸载弹层时弹回来，不留透明遮罩）、台账改状态后的行高亮与汇总数字、状态轨的连线填充与当前步移动、
工作台分组与项目卡片进入、核实卡与动议卡。大屏 `/monitor` 不加装饰动画，KPI 数字过渡评估后放弃。

### 26.7 核实分三小步、PM 随时可改流程图（2026-12-28）

**起因**：用户看过按新流程重做的界面设计稿后提了两条规则——PM 接到任务后必须**先核对流程图对不对、不对可以改**；
提交判断之后 PM 也**可以自行改图**（不用找人解锁）。但改图时如果流程优化线已经登记了动议，要**强制重新提交动议**，
在 PM 反馈已重新提交之前，流程状态重置为「未提交动议」。追问后用户又定了两点：重新提交是**重新填写一个动议**；
改图的权限**只给 PM**，项目管理办公室不能改。设计方向选的是方案 A「一步一步走」（`design/flow-v4/`），同日实现。

**用户定的规则**

- 核实拆成三小步，按顺序走：① 核对流程图（有问题就改，改完自动保存）→ ② 标出分行自定义节点 → ③ 定线。
  ① 没点「流程图没问题，下一步」之前，② ③ 锁定。
- 定线之后 PM 一方（主负责 PM / 被整体交付管理的 BH）仍可改流程图的步骤；PMO 岗位、CTO 与其他成员不能改。
- 流程优化线已登记动议时改图：原动议**作废**（记录保留、显示作废人与时间），项目回到「未提交动议」，
  PM 要**重新填写**一个动议，登记之后才能继续上报进度。

**实现**

- 核对 `POST /api/projects/{id}/chart/check`：记 `chart_checked` 事件并留下流程图指纹（`stepsFingerprint`，步骤的
  SHA-256）。`chartCheckedTx` 用指纹比对当前流程定义：没核对过、或核对之后图又改过，都算「未核对」。权限与核对按钮
  一致——PM 一方与管理员，PMO 不能代核对。老流程项目与非台账项目没有这一步（400）。
- 定线门：`PUT /branch` 先查 `chartCheckedTx`，未核对 409「请先核对流程图」。**已定线后恒为已核对**——改线、
  改图都不要求重新核对。
- 改图门 `chartEditBlockTx`（挂在 `PUT /api/admin/processes/{id}` 上，只在步骤真的变了时生效；只改名、改申报人不算改图）：
  管理员放行；PM 一方按 `newFlowMayEditChart`——项目进行中、未进待确认、且第一阶段处于进行中或评审中
  （核实 / 初步分析 / 科技经办评估中 / 流程优化）可改，其余 409 沿用「已锁定」提示；PMO 岗位 403「流程图由项目经理修改」。
  提交人的改单窗口（需求还没开始处理）不受影响。老流程项目仍走 `chartLockedTx`，行为不变。
- 改图联动 `afterChartEditTx`（`backend/followup.go`）：As-Is 基线刷成新图；已标自定义节点里图上已不存在的自动清掉，
  保留的标记原样；动议线有在途动议就 `voidMotionTx` 作废（记 `motion_voided` 事件）；评估中（阶段 in_review）撤回这一轮评审
  （`withdrawn`），项目回到初步分析；初步分析里新增的节点要补写原因与方案，消失的节点自动去掉。
- 能力位：`GET /intake` 多 `chartChecked`、`branch.canEditChart`、`nodesLeft` / `reasonNodesLeft`（「还差几项」按**节点数**，
  不再按字段数；动议线恒为 0）；项目摘要在新流程下 `can.confirmChart` = 未定线且 PM 一方可核对；
  摘要的 `can.editFlow` 仍是「能打开流程编辑器（改名 / 申报人）」的旧口径，定线后关闭——能不能改**步骤**
  只看 `branch.canEditChart` 与服务端的 `chartEditBlockTx`。`GET …/motion` 多 `voided[]`。
- 界面（方案 A「一步一步走」，`components/projects/project-shell.tsx` + 各阶段任务卡 `project-task.tsx`）：
  新流程项目页页头只有名称 / 状态 / 一个主按钮，状态轨只出现一次，成员收成一行；正文只有**当前这一步的任务卡**，
  动态 / 计划 / 流程图 / 概览 / 背景收进折叠条，右栏取消。核实卡是三小步，第③步定线**只有一个按钮**——没标分行自定义节点就是「没有分行自定义节点，去提交流程优化」，标了就变成「有分行自定义节点，转给科技经办」（用户 2026-12-28 看实现后要求，取代原先的二选一两个按钮；还差原因时按钮禁用并说明）；分析卡底部一条「还差 N 个节点」+ 主按钮
  「提交给科技经办」；评估中 PM 看到的是「已提交，等评估」；流程优化卡在动议作废后显示作废记录与「重新登记动议」表单。
  页头「修改流程图」先弹确认，三种情形各写明后果（还没定线 / 分析中 / 已登记动议），确认后才进编辑器。
  工作台四张卡并成一张清单，按「等你做 / 等你确认 / 在等别人 / 要留意」分组，每个项目一行一个按钮；
  流程项目列表「等你处理的」排在最前。手机版同步。

**实现时定下来的（用户没有逐条确认）**：评估中改图撤回评审、回到初步分析；推进中与待确认期间不允许改图；
右栏去掉而不是保留；「还差几项」按节点数；设计稿里的「提醒一下」「填好」两个小功能没做；列表排序「等你处理」在前。视觉细节（字体、配色、圆角）向设计稿对齐放到下一步，本轮只做结构与文案。

**评估中存量的迁移（2026-12-28 用户定，见 26.2）**：`backfillBranchFlow` 对第一阶段 in_review 的老流程项目按
26.2 的两条口径迁移后，项目在 `GET /intake` 上的表现与用户正常定线后的口径完全一致——迁 custom 的
`chartChecked` / `branch.decided` 为 true、`branch.value` 为 "custom"、`customNodes` 列出登记的分行节点（名称按流程图补）、
`branch.canEditChart` 对 PM 一方 true、对 PMO false（评估中环节按 26.7 的改图规则放行）；回核实的 phase=verify、
`chartChecked` 为 false（老流程没核对过，从第①步做起）、撤回的评审在 `reviewStatus` 显示 withdrawn。
前端事件文案按 detail 分叉：迁 custom 复用「核实流程定线：转科技经办线」的 branch_decided 渲染（body 里带迁移说明的
note 与节点原因），回核实复用「存量项目切换到新流程」的空 branch 渲染，撤回评估复用 review_withdrawn 的渲染
（detail 带 `migrated:true`），前端不需要为迁移单开分支。

---

## 附录：调研来源

**读到原文**

- Linear — Updates：https://linear.app/docs/initiative-and-project-updates
- Plane — Project updates：https://docs.plane.so/communication-and-collaboration/project-updates
- Jira Cloud — What are permission schemes：https://support.atlassian.com/jira-cloud-administration/docs/what-are-permission-schemes-in-jira

**BPM / 审批（另有一轮子任务通读官方文档；Camunda 读的是官方文档仓库里的同路径源文件，飞书、宜搭为帮助中心正文）**

- Camunda 8 — User tasks：https://docs.camunda.io/docs/components/modeler/bpmn/user-tasks
- Camunda 8 — Multi-instance：https://docs.camunda.io/docs/components/modeler/bpmn/multi-instance
- Camunda 8 — Timer events：https://docs.camunda.io/docs/components/modeler/bpmn/timer-events
- Camunda 8 — User task authorization：https://docs.camunda.io/docs/components/tasklist/user-task-authorization
- 飞书审批 — 管理员设计审批流程：https://www.feishu.cn/hc/zh-CN/articles/360036163653
- 飞书审批 — 审批人异常流转规则：https://www.feishu.cn/hc/zh-CN/articles/360049067817
- 飞书审批 — 转交、加减签、回退审批：https://www.feishu.cn/hc/zh-CN/articles/360049067381
- 飞书审批 — 超时规则：https://www.feishu.cn/hc/zh-CN/articles/852878870528
- 飞书审批 — 修改规则：https://www.feishu.cn/hc/zh-CN/articles/230164856321
- 宜搭 — 审批人节点：https://docs.aliwork.com/docs/yida_support/_2/trbqg6/rq8i94
- 宜搭 — 超时处理规则：https://docs.aliwork.com/docs/yida_support/_2/ef8e88/aglbg3
- 宜搭 — 流程版本控制：https://docs.aliwork.com/docs/yida_support/_2/ef8e88/daeh3v
- 企业微信 — 审批接口（节点类型、或签 / 会签 / 依次审批字段）：https://developer.work.weixin.qq.com/document/path/91983

**仅见检索摘要（原文需登录或动态渲染）**

- 飞书审批 — 成员手册：https://www.feishu.cn/hc/zh-CN/articles/102254611657
- 钉钉 — 设置审批流程：https://alidocs.dingtalk.com/i/p/L4BYmaE53pwmNA8EYRBGveyB7Z041mDA
- Basecamp — Features：https://basecamp.com/features ；Hill Charts：https://basecamp.com/hill-charts
- RACI：https://en.wikipedia.org/wiki/Responsibility_assignment_matrix
- Asana 权限指南（社区）：https://forum.asana.com/t/asana-permissions-the-guide-2026/1133053

**开源仓库数据**（GitHub API `repos/{owner}/{repo}`，2026-11-23）

- https://github.com/makeplane/plane
- https://github.com/wekan/wekan
- https://github.com/opf/openproject
- https://github.com/Leantime/leantime
- https://github.com/kanboard/kanboard
- https://github.com/go-vikunja/vikunja
- https://github.com/kuaifan/dootask
- https://github.com/hcengineering/huly-selfhost
