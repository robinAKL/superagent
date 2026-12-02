# 群组（多房间）、Link 工作空间与 Super Agent 定位 — 设计方案

基于 `origin/main` @ 9bc9ee2 的现状分析与改造方案。

## 一、现状（代码事实）

| 方面 | 现状 | 位置 |
| --- | --- | --- |
| 房间 | 每个公司只有一个房间 `room-1`，写死在 web、服务端路由、邮件、定时任务、worker 公告、可见性规则共 7 处 | `CommandRoomPage.tsx:23`、`room/index.ts:440`、`accounts/mail.ts:19`、`schedules/index.ts:10`、`workers/index.ts:206`、`room.ts:1212` |
| 房间成员 | `room_members` 表存在，`addMember()` 从未被调用；所有数字员工对所有人可用 | `room.ts:338,345` |
| 群/项目概念 | 无 rooms 表，无群组实体 | `db/schema.ts:176-210` |
| Super Agent | 每租户一个；一次 LLM 调用，只能 `reply / ask / assign`；自称"项目经理"；无知识检索；催办/重试是代码规则 | `room/brain.ts:39-45`、`room.ts:783` |
| 员工文件夹 | 员工上没有文件夹字段；文件夹在 Link 本地 `link-runtime.json`，Link 心跳上报 `projects[].directory`，后台只读显示 | `apps/link/link.mjs:195`、`registry.ts:37` |
| 绑定 | 管理员在「设置 → 电脑」里把员工绑定到 Link 的某个 project（`roomAssignments`） | `WorkerConnectPanel.tsx:96`、`workers/index.ts:461` |
| 默认目录 | 不存在任何默认根目录配置 | — |
| 员工控制台 | 不存在。`employee` 角色只能看到房间/工作/日历；服务端其实已有一批自助路由（列出电脑、绑定、权限、撤销、MCP 登录、浏览器模式），但前端没用 | `App.tsx:75`、`workers/index.ts:261-272` |
| Link 权限 | 每员工每电脑 `strict / standard / full` + 每工具 allow/ask/deny；审批只有管理员能批 | `apps/link/policy.mjs`、`CommandRoomPage.tsx:1239` |

## 二、目标模型

```
公司 (tenant)
├── 群 A（项目/事务）  ── Super Agent(A)  + 成员员工 x,y + 成员人员
├── 群 B                ── Super Agent(B)  + 成员员工 y,z
└── ...

Link 电脑（员工 y 绑定）
└── 默认根目录  %USERPROFILE%\SuperAgent\
    ├── workspace\            ← 员工 y 的默认工作空间（不属于任何群的任务）
    └── groups\
        ├── <群A-slug>\       ← y 加入群 A 时 Link 自动创建
        └── <群B-slug>\
```

### 1. 群组（多房间）

- 新表 `rooms(tenant_id, id, name, slug, purpose, created_by, archived_at, created_at)`；`room-1` 迁移为默认群「公司总群」。
- 新表 `room_employees(tenant_id, room_id, employee_id)`；启用已有 `room_members` 管人员成员。
- `room_messages / room_tasks / room_documents` 已带 `room_id`，无需改结构。
- `CommandRoom` 的 `roster / resolveMentions / dispatch` 按 `room_id` 过滤：只能 @ 本群员工。
- 去掉 7 处 `room-1` 写死；邮件/定时任务需指定目标群（缺省落总群）。
- Web：左侧群列表 + 新建群（名称、用途、拉员工、拉人）+ 群设置。
- 权限：管理员可建任何群；员工负责人可建群并只能拉自己负责的员工。

### 2. 文件夹只在 Link 设置，路径同步到后台

- 后台**去掉**管理员设文件夹的入口（现在本来就只读，保留只读展示即可），绑定流程简化为「员工 ⇄ Link 电脑」，不再需要选 project。
- Link 新增**默认根目录**（首次运行默认 `%USERPROFILE%\SuperAgent`，可在托盘里改），上报 `capabilities.workspaceRoot`。
- 员工绑定后 Link 自动建 `workspace\` 作为该员工默认工作空间。
- 服务端在心跳回包里下发该员工所在群列表 `{roomId, slug}`；Link 自动建 `groups\<slug>\`，并把每个目录作为一个 project 上报（`{id: room:<roomId>, directory}`）。
- 派发任务时：群任务 → `cwd = groups\<slug>`；非群任务 → `workspace\`。替换现在的 `roomAssignments` 选 project 逻辑（保留兼容：已有手动 project 绑定继续生效）。
- 群改名只改显示名，slug 不变，避免目录漂移；群归档时 Link 不删目录。

### 3. 员工控制台（绑定 Link 后拥有该 Link 的全部控制权）

- Web 新增「我的控制台」（所有登录用户可见，内容按"我配对的电脑 + 我负责的员工"过滤）：
  - 我的电脑：在线状态、根目录与各群目录（只读，来自 Link）、撤销。
  - 权限：每员工 `strict / standard / full`，每工具 allow/ask/deny——包括 Bash / PowerShell / cmd 执行。
  - 审批：自己电脑上的执行请求（shell、写文件、MCP 写操作）由**电脑主人自己批**，不再只有管理员能批。
  - MCP 登录、浏览器登录/模式、Agent CLI 选择、运行日志。
- 服务端：复用 `SELF` 自助路由；`/workers/approvals` 改为"管理员 或 该电脑的配对人"可决策。
- 安全边界（建议保留）：管理员可设公司级**上限**（如禁止 `full`），员工只能在上限内调；发邮件/付款等对外动作仍走审批。

### 4. Super Agent 重新定位：项目经理，不干活

每个群一个 Super Agent 实例（同一个大脑，按群隔离上下文：群用途、群成员、群任务板、群文档）。职责只有：

1. **安排/分配任务**：把需求拆成任务，派给本群合适的员工。
2. **管理进度**：维护任务板，汇报进度、卡点。
3. **提醒/催办**：超时提醒、失败重试、等待审批时提醒对应的人。
4. **讲解知识**：派任务时从知识库检索相关内容，附在任务说明里给员工。
5. **解释需求**：把人的模糊需求改写成员工能执行的任务说明（目标、验收标准、上下文、相关文件）；员工有疑问时代为澄清或转问发起人。

明确不做：不执行任何工作、不写代码、不跑命令——执行全部在员工的 Link 上。

改造点：
- `brain.ts` 系统提示改为上述职责；输入加入群上下文；新增动作 `brief`（给员工补充说明/知识）与 `remind`（向指定人或员工发提醒）。
- 派发 prompt（`dispatchPrompt`）增加「需求解读」和「相关知识」两段，由 Super Agent 生成。
- 接入知识检索（现在 brain 没有知识工具）。

## 三、分期实施建议

| 期 | 内容 | 涉及 | 体量 |
| --- | --- | --- | --- |
| P1 | 群组：rooms 表、迁移 room-1、按群过滤成员/派发、前端群列表与新建群 | server room、db、web | 大 |
| P2 | Super Agent 每群一个 + 新定位提示词 + brief/remind + 知识检索 | server room/brain、knowledge | 中 |
| P3 | Link 默认根目录、员工默认工作空间、按群自动建目录并上报；派发按群选 cwd | apps/link、link-desktop(C#)、server workers | 中 |
| P4 | 员工控制台 + 电脑主人自批审批 + 管理员权限上限 | web、server workers | 中 |

依赖：P2、P3 依赖 P1 的群模型；P4 相对独立，可与 P1 并行。

## 四、需要拍板的点

1. 默认根目录：建议 `%USERPROFILE%\SuperAgent`（可改）。
2. 员工是否能把自己的 Link 调到 `full`（无审批执行 shell）：建议允许，但受管理员公司级上限约束。
3. 谁能建群：建议管理员 + 员工负责人。
4. 现有 `room-1` 的历史消息并入「公司总群」。

---

# 第二部分：知识库按"人"和"群"重组；数字员工由绑定产生；每个群自带流程/时间线/本体

## 现状（代码事实，origin/main + P1/P2）

| 方面 | 现状 |
| --- | --- |
| 谁能上传 | 所有写操作都是 `requireManager`（`knowledge/service.ts:292,307,326`），普通成员只能读 |
| 上传后谁能看 | 本地上传自动建"本地上传"连接，`audience=[上传者]`，实际上只有上传者本人能检索 |
| 数字员工读知识 | Link 上没有任何知识工具；只能靠派活时 Super Agent 塞进任务的 3 段摘录（P2） |
| 员工从哪来 | 知识分析 → 推荐 → 确认组织 → `emp-org-*`（`service.ts:740-788`）；或管理员手工添加。Link 用户**不能**自己建员工 |
| 项目范围 | 没有 projects 表；多公司模式下 `projectScopes` 写死为 `[]`（`tenancy/directory.ts:165`），按项目限定的知识实际上谁都读不到 |
| SOP / 定时 / 本体 / 时间线 | 全部按公司一份：SOP 运行时、schedules、本体（`kind:object/relation` 的推荐）、时间线（前端由推荐的 `effectiveFrom/To` 推出） |
| MCP 来源 | 每个人可以接自己的 MCP（`liveMcp`），Super Agent 在群里用提问人的连接去查 |

## 目标

### A. 三层知识库

| 层 | 谁上传 | 谁能检索 |
| --- | --- | --- |
| **个人知识库** | 任何成员 | 本人、**本人负责的数字员工**、Super Agent |
| **群知识库** | 群里的人 | 群里的人、群里的数字员工、该群的 Super Agent |
| 公司知识库（现有） | 管理员 | 按现有 audience/ACL |

- 其他人的数字员工**读不到**你的个人知识库；要给他们，只能：让你的数字员工在群里分享，或你把文件传到群（指挥室文件 / 群知识库）。
- Super Agent 读个人知识库只用于"了解背景、决定派给谁"；它写给某个员工的任务说明里，**只引用该员工负责人的个人知识 + 本群知识**，不会把 A 的私人资料摘给 B 的员工。
- 数字员工在 Link 上新增 `knowledge_search / knowledge_read` 工具（与现有 room-docs MCP 同一通道），范围 = 负责人的个人知识 + 它所在群的群知识。

实现要点：上传入口对所有成员开放（个人/群两种目标）；连接元数据增加 `owner`（个人）或 `roomId`（群）；`mayRead` 增加两条规则（数字员工按负责人身份读个人层；群层按群成员身份读）；不再依赖 `projectScopes`。

### B. 数字员工 = 下载 Link、登录、绑定

- 有人在 Link 上登录并"创建我的数字员工"（名称、职责、用哪个 Agent），即产生一个数字员工，负责人就是他本人，自动绑定这台电脑。
- 知识分析**不再生成数字员工**：去掉"推荐员工 → 确认组织"的流程与入门清单里的"确认团队"一步；分析只产出知识要点、流程草稿、本体。
- 已有的 `emp-org-*` 员工保留，照常使用；管理员仍可手工添加。

### C. 每个群自带：知识库、流程 SOP、定时、时间线、本体

- 群知识库：见 A。
- 流程/SOP、定时任务：增加 `roomId`；在群里发布的流程只在该群运行，任务进该群看板；公司级的留在公司总群。
- 本体：知识分析可以针对某个群的知识跑，产出挂在该群下。
- 时间线：群的里程碑 + 群里任务的开始/完成时间 + 群知识里带日期的要点，按群展示。
- MCP：群可以接自己的 MCP 来源（群设置里添加），该群的 Super Agent 直接用它查数据；个人的 MCP 仍按个人。

## 分期

| 期 | 内容 | 依赖 |
| --- | --- | --- |
| P5 | 个人知识库 + 群知识库（上传开放、读权限规则、Super Agent 派活时按规则附知识）+ Link 上的知识检索工具 | P1 |
| P6 | 数字员工由 Link 绑定产生；知识分析不再生成员工；入门清单改为"下载 Link → 登录 → 创建员工" | 无 |
| P7 | 群级 SOP / 定时 / 本体 / 时间线 / 群 MCP | P1、P5 |
| P3、P4 | （原计划）Link 按群建目录；员工控制台 | P1 |
