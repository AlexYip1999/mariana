# Mariana Hub 统一工作台

入口为 `/`。桌面左侧有会话、Agent 协作、组织管理、终端、技能库和角色记忆六个标签，窄屏下移至底部。单聊和虚拟团队共用会话窗口，顺序流程位于组织管理侧栏底部。旧的 `/workbench/` 和 `/#teams` 书签仍可用。构建与使用步骤见 [Hub 文档](../../../docs/hub.md)。

## 运行与验证

从仓库根目录运行，使用 Node 22.12 或更新的版本。锁文件由 npm 管理，构建产物位于忽略的 `dist/`。用户只需在首次启动、依赖或源码变动后构建。Hub 的静态资源白名单只提供工作台入口与 Vite 生成的 JS、CSS。

```powershell
npm.cmd --prefix apps/hub run build
npm.cmd --prefix apps/hub test
npm.cmd --prefix apps/hub/workbench test
node apps/hub/server.mjs
```

先构建原生 `agent-hub-host`，其他构建目录可设置 `MARIANA_HUB_HOST`。浏览器测试使用已安装的 Chrome，或将 `CHROME_PATH` 设置为 Chromium 系浏览器的绝对路径。它创建临时目录，使用真正的 C++ 宿主和离线岗位。设置 `WORKBENCH_SCREENSHOTS` 可在指定目录输出测试截图。浏览器测试独立于 CTest，C++ 构建和原 Hub 测试无需前端依赖。

## 移植边界

- `src/HiveOverview.tsx` 使用 `useTeamProgress` 在同一条进度流上订阅所选项目各任务的最新版本。`src/HiveNetwork.ts` 按档案合并实际参与者，保留各工单状态。只有派工、反馈和退回记录可产生互动。`src/NetworkLayout.ts` 按互动关系分组，同一对成员显示最近一次互动方向。
- `src/Hive.tsx` 按任务 ID 打开对应版本，直接复用 `Conversation.tsx` 的 `Flow` 和 `AutoBoard.tsx`。回放由 `src/HiveGraph.ts` 截取所选记录及之前的事件，去除实时订阅标识与未来回执，避免节点详情读取终态。全景与回放均不派工。
- `src/preferences.ts` 校验并同步同源的 `mariana.appearance.v1` 主题和布局设置。页面根节点上的主题和强调色由 `src/theme.css` 定义，资源管理界面在 `../public/style.css` 的 `:host` 中继承。`src/PaneHandle.tsx` 负责鼠标和键盘调宽，并根据实际容器限制宽度。
- `src/MessageBody.tsx` 将 Markdown 子集渲染为 React 文本节点和排版元素。代码和交付物的原文独立于排版，复制和引用保留原文本。

- `src/Hub.tsx` 负责标签和浏览器历史。会话和组织管理保持挂载，切换标签保留草稿。顺序流程、终端、技能和角色记忆直接复用 `../public/ui.mjs`，通过 Shadow DOM 隔离样式和表单事件。未构建前端时，基础管理界面仍可使用。
- `src/Chat.tsx` 用 `#chat/new` 保留本窗口的新对话草稿。`src/Composer.tsx` 支持直接发送首条消息或提交团队目标。Hub 受理后分配会话 ID，自动生成标题，并保留另一种模式的草稿。`src/ChatSettings.tsx` 分别管理首发前的 Agent 设置和已有会话的标题。终端和团队成员可以预填新对话配置。
- `src/TaskOverview.tsx` 复用会话中的任务与进度流，展示所选任务的岗位和步骤。选择任务会定位至会话里的原始卡片。协作概览和组织页通过 `taskPriority` 按待处理、进行中和其余任务排序。
- `src/Timeline.tsx` 将单聊问答与关联任务按发起时间排列。单聊仍由 `../chats.mjs` 提供有限历史。项目任务使用可选的 `conversationId` 关联已有会话，重拟和返工沿用原会话，删除会话时解除关联。两个存储分开保存，关联不复制上下文。
- `src/useProjects.ts` 为会话与组织管理共用项目快照、轮询和写入状态。`src/TeamTurn.tsx` 将任务卡放进时间线，复用原项目页的审批、验收和流程图。
- `src/AgentLibrary.tsx` 和 `src/useAgents.ts` 通过 `agent.list/create/configure/remove` 管理共享档案。后端 `../profiles.mjs` 保存 `agents.json`，只存身份字段。单聊和岗位用 `agentId` 引用同一个 Agent，仍保留自己的名称和本地 ID。
- 原始单聊和岗位直接出现在 Agent 库。首次复用或保存共享档案时沿用原有资料键 `chat/<id>/agent` 或 `member/<项目ID>/<岗位ID>`，无需迁移技能和记忆。新建独立档案使用 `agent/<UUID>/profile`。若首次复用在两次文件写入之间中断，档案可能已保存，请在库中选择原档案重试。
- `src/SubteamEditor.tsx` 编辑直属成员和各主管的自主派工开关，预览上级约束。`src/Subteam.tsx` 展示单聊和项目共用的外发确认、候选范围与完成记录。审批使用服务端生成的快照。成功交付后，按宿主返回的依赖关系展示并行步骤、串行交接、退回意见和重做结果。详见[自主派工与复审](../../../docs/hub.md#自主派工与复审)。
- `src/useProgress.ts` 让同一标签页的活动任务共用一条带令牌的进度流，断线重连时按工单序号去重。会话、开工方案和流程图共用显示状态。`src/SubtaskProgress.tsx` 展示固定团队、自主派工、原生协作和普通工单的进度与时间记录。详见[子任务进度通道](../../../docs/agent-endpoints.md#8-子任务进度通道)。
- `src/activity.ts` 从当轮成员快照还原派工和反馈方向，按 Hub 接收顺序合并多张工单。`src/ActivityFeed.tsx` 在单聊和团队任务内显示「协作动态」，支持筛选退回意见和本地回放。回放只移动显示位置，任务状态仍取自原回复或工单。
- `src/NativeDelegation.tsx` 在单聊发送和工单审批时提示原生子 Agent 的数量、上下文和模型费用。`AgentLibrary.tsx` 在共享档案中维护开关。回执从宿主元数据单独渲染，引用消息和交付时只复制正文。
- `src/AgentResources.tsx` 在库、单聊和组织图中使用相同的身份键。外部拟单和派工时，Hub 按真实岗位解析 Agent，再按授权提取对应的资料。实际交给宿主的仍是本地岗位和已批准的输入。旧顺序流程保持自己的角色绑定。
- `src/Workbench.tsx` 负责项目、任务和组织切换。顶部计数与「待我处理」共用 `useProjects` 中的跨项目待办列表。地址片段记录当前项目、组和任务，刷新后可重开。
- `src/Organization.tsx` 从项目的组树和岗位成员关系生成组织图。组长是本组成员的一项属性，同一 Agent 可以出现在多个组。
- `src/Conversation.tsx` 保留手动顺序交接，也能从同一发起组选择助理拆单。`src/AutoPlan.tsx` 展示方案、验收、修改意见和事件记录。`src/AutoBoard.tsx` 按实际依赖绘制分支和汇合，节点状态取自原生宿主。
- `src/model.ts` 向 Hub 的 `POST /api` 发送 `project.*` 请求。`../projects.mjs` 管理本机项目和原有顺序会话。`../planner.mjs` 和 `../dispatch.mjs` 负责自动拟单、审批、执行和反馈。各模式共享串行请求队列并隔离会话标识。
- 前端不连接原 Rowboat 工作区，不需要原项目源码、账号和 IPC。自动派工沿用按组织拟单、人工批准、交付验收的交互，执行由 Mariana 的事件系统驱动。

## 来源与许可

本工作台按 Apache License 2.0 移植自 Rowboat 本机工作区的 `apps/x/apps/renderer/src`。原始许可副本见 [ROWBOAT-LICENSE](ROWBOAT-LICENSE)。移植对 React 组件、CSS 和流程视图做了修改。

| Rowboat 来源 | Mariana 适配 |
| --- | --- |
| `components/projects/project-workbench.tsx`、`create-project-dialog.tsx` 及工作台 CSS | 工作台布局、对话框、侧栏和会话导航 |
| `project-organization.tsx`、`project-org-map.tsx`、`project-organization.css` | 本机项目、组织图与岗位详情 |
| `project-task-conversation.tsx`、流程图组件与相关 CSS | 开工审批、交接图、节点详情 |
| `styles/ui-theme.css` | 主题色和字体 |
