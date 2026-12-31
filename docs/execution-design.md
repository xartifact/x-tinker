# 工作项委托与 Agent 执行

架构设计。当前已实现独立 Worker 和 x-arbiter 两条路径。实际部署和支持范围见[运行手册](native-worker.md)。

## 两个独立选择

工作项交给哪个执行端，由项目引用的执行配置决定。执行端用哪个 Agent，由该配置中的工具选择决定。例如同一个 Codex 任务可以交给独立 Native Worker，也可以委托给支持 Codex 的 x-arbiter 节点。一次执行只选一个端。

```mermaid
flowchart TD
  W[获批工作项] --> D[x-tinker 调度器]
  D --> R{解析执行配置}
  R -->|未启用| B[保留批准记录并说明原因]
  R -->|arbiter| A[ArbiterExecutor]
  R -->|worker| L[Worker 任务队列]
  A --> X[x-arbiter 节点]
  L -->|Worker 主动领取| H[Native Worker 工作区与验证流程]
  H --> C[AgentAdapter]
  C --> P[Pi / OMP / Codex / Grok]
  X -->|签名回调| S[统一结果处理]
  H -->|Worker 上报| S
  S --> W2[更新工作项与执行历史]
```

- **调度器**负责检查审批、可信来源和项目绑定，生成任务指令，原子领取工作项，记录运行和处理结果。执行端不解释 GitHub 的事件类型。
- **执行端**负责从接受任务到返回交付结果。x-arbiter 沿用现有节点协议。Native Worker 主动向 Server 注册、上报能力和心跳、领取任务并回传结果。Worker 管理独立 worktree、调用工具、验证改动和创建草稿 PR。Worker 可部署于宿主机、独立容器或远程机器。可直接使用 Server 数据库保存待领取任务，Worker 无需开放入站端口。
- **Agent 适配器**只处理对应 CLI 的非交互调用、输入、退出状态和日志格式。每种 CLI 的登录状态、参数及能力需单独验证。增加一种 CLI 不改变审批或派发逻辑。

## 最小接口

以下 TypeScript 描述内部契约。执行端实例已绑定系统配置，凭据、节点地址和本机目录不进入通用任务消息。

```ts
type Task = {
  attemptId: string
  workItemId: string
  projectId: string
  repositoryId: string
  remote: string
  base: { branch: string; commitSha: string | null }
  prompt: string
  verifyCommand: string | null
}

type Acceptance =
  | { kind: "accepted"; runId: string }
  | { kind: "refused"; reason: string }
  | { kind: "unknown"; reason: string }

type Result = { attemptId: string; runId: string } & (
  | { kind: "pr_open"; prUrl: string; commitSha: string }
  | { kind: "failed"; stage: string; reason: string }
)

interface Executor {
  check(): Promise<{ agents: string[]; blocker?: string }>
  submit(task: Task): Promise<Acceptance>
}

interface AgentAdapter {
  probe(): Promise<{ available: boolean; reason?: string }>
  run(input: {
    cwd: string
    prompt: string
    signal: AbortSignal
    log: (line: string) => void
  }): Promise<{ ok: true } | { ok: false; reason: string }>
}
```

`check` 用于设置页检测和派发前检查。校验所选 Agent、登录状态、工作区及交付权限。远端协议无法确认的能力应标为未验证。CI 预检查只读配置，不在 Webhook 入库事务中探测网络或运行 CLI。

`submit` 只确认是否受理。调度器在领取时持久化唯一的 `attemptId` 和执行配置版本，受理后关联执行端返回的 `runId`。Worker 模式先将尝试写入持久队列，再以 `attemptId` 作为运行 ID 返回。Worker 通过认证后原子领取，绑定节点和租约，确认领取后才启动子进程。心跳丢失不能证明旧进程已停止。远端沿用现有 `/v1/dispatch`，通过工作项及运行 ID 映射回本次尝试，无需要求旧节点识别新字段。签名回调先验签，再转换为内部结果。提前到达的已验签结果暂存，等运行 ID 绑定后核对，未匹配的结果不得更新工作项。

| 情况 | 调度器动作 |
| --- | --- |
| 未配置、工具不可用或明确拒绝 | 记录具体原因，允许修正后派发 |
| 超时、连接中断、服务重启后受理状态不明 | 保留运行记录并提示核查，禁止自动切换执行端或重复启动 |
| 执行明确失败 | 记录失败阶段、日志摘要，重试创建新的尝试 |
| 已创建草稿 PR | 保存 PR 地址和提交 SHA，状态改为 `pr_open` |
| 重复结果或旧尝试晚到 | 保留当前结果，禁止覆盖新尝试 |

Worker 和 x-arbiter 共用结果处理事务。只有匹配当前尝试、运行 ID 和运行中状态的结果才能改变工作项。首版以草稿 PR 为交付目标，CLI 成功退出只表示编辑阶段完成。合并仍需仓库侧审批。

## Worker 源码管理

Git 托管平台保存已推送的代码。Server 持久化仓库绑定、分支、实际基线 SHA、尝试 ID、执行节点和交付结果。Worker 直接从绑定的 Git 服务拉取源码。项目创建和事件接收都不下载代码。未提交的修改只存在于执行节点，丢失节点后不能靠 Server 数据库恢复。

### 存储位置

| 部署方式 | 数据目录 |
| --- | --- |
| 宿主机 Worker | 运行 Worker 的用户目录下的 `~/.x-tinker/worker-data/` |
| 容器 Worker | 将独立持久卷挂载到固定路径，例如 `/var/lib/x-tinker-worker/` |
| 多节点 | 各节点独立缓存，调度优先考虑有缓存的可用节点 |

同一 Worker 将裸仓库放入 `repos/<key>.git`，工作区放入 `worktrees/<attemptId>/`。两者在同一持久根目录，容器重建后保持挂载路径稳定。缓存键由授权范围、平台实例和稳定仓库 ID 生成。分支名、Issue 标题及外部 URL 不直接作为路径。缓存不跨授权范围共享。

### 从领取到清理

1. 领取后核对项目绑定和授权范围。仅使用管理员确认的 Git HTTPS 或 SSH 地址，拒绝事件正文指定的下载源。私有库通过 Worker 本机凭据管理器或挂载的只读密钥访问，校验 TLS 或 SSH 主机身份。禁止把凭据拼进 URL、任务消息或日志。内网仓库要求该节点能解析域名并访问内网。
2. 按仓库加锁。首次创建临时裸仓库，设置 origin，按目标分支执行 `git fetch --no-tags`。成功后原子移入缓存。后续 fetch 更新远端跟踪引用、复用已有对象。分支须通过 Git 引用校验，调用 Git 使用参数数组。拉取失败时记录原因，禁止默默用旧分支执行。
3. Issue 首次执行解析默认分支 HEAD，CI 与运行时任务按指定提交取代码。核对提交存在且属于授权仓库和允许的引用，将实际 SHA 写回 Server 后再执行。同次尝试恢复时复用该 SHA。无法取得指定版本时阻塞并提示，禁止自动替换成最新版本。
4. 在锁内以固定 SHA 创建独立的 detached worktree，随后释放锁。不同任务可并行编辑。只有宿主的受信任 Git 管理进程可以写共享缓存。隔离执行时仅提供任务文件和必要的只读上下文。子模块和 Git LFS 涉及额外来源及认证，按项目显式允许并检查完整性，缺少必需对象时停止。
5. 发布步骤将提交推送至工作项专用分支。确认远端提交及 PR 后清理该次 worktree。等待输入的工作区保留在原节点，失败工作区按期限保留。回收缓存前核对活跃租约、保留工作区和未推送成果。若要求跨节点续跑，需另行保存受控检查点。
6. 可选复用本机已有仓库时，由 Worker 管理员绑定路径并核对 origin，只读取已提交对象，仍通过独立工作区执行。默认自动托管，用户无需指定本地路径。

## 系统设置与项目

系统设置中维护命名执行配置，例如「本机 · Codex」和「研发节点 · Pi」。每份配置选一个执行端和一个 Agent。只有选择 x-arbiter 时才显示节点地址与凭据引用。选择 Worker 时展示相应节点上报的 CLI、隔离能力和工作目录。验证命令和仓库归属仍由项目管理。

项目创建流程保持不变。创建后从「修复策略 → 执行环境」选择「不派发」或已有配置。这里使用平台无关的名称。x-cart 继续作为独立可选集成。审批策略与执行配置分开，开启执行环境不会自动批准 Issue。旧的共享和独立配置解析为 x-arbiter 配置，停用项目保持停用，缺失配置时禁止回退到本机。

## 用本仓库 Issue #1 验收

1. 为测试项目选择「本机 · Codex」，不配置 x-arbiter。确认 GitHub Issue #1 仍需审批。审批前不启动进程。
2. 获批后从已绑定仓库获取默认分支并记录实际基线 SHA。CI 和运行时修复使用事件固定的 SHA。在独立 worktree 中执行，不触碰开发者当前的未提交改动。
3. 将 Issue 内容当作不可信输入，通过标准输入或参数传递给 Agent，不拼入 shell 命令。仅运行管理员配置的可执行文件。公开来源的自动执行必须限制可信触发者，并在隔离环境中运行 Agent 和仓库测试。worktree 只隔离文件变更，无法限制进程权限。缺少隔离条件时阻止无人值守执行。
4. 本机宿主核对变更、执行验证并记录结果。Agent 和测试进程不继承发布凭据。验证通过后，由受信任的发布步骤提交到专用分支并创建关联 Issue 的草稿 PR。发布结果不明时先检查远端分支和已有 PR。
5. 检查重复投递、进程异常、验证失败、重启和晚到回调。只有一次有效交付，失败可追踪，结束后仅清理本次创建的工作区。
6. 换用 x-arbiter 运行相同契约测试，验证现有节点协议和状态兼容。再接入第二个本地 CLI，确认只需新增 Agent 适配器及注册项。

## 实施顺序

1. 从 `apps/server/src/dispatch/index.ts` 提取 x-arbiter 专用参数检查、请求组装和响应判定。保留工作项领取、运行时来源检查及提示生成逻辑。覆盖人工审批、CI 自动派发、手动重试三条入口。
2. 增加执行配置解析、尝试记录和统一结果处理。沿用旧配置读取和签名回调，先用测试执行端验证并发、去重和恢复。
3. 实现独立 Worker及一种已验证的 CLI，先在临时仓库完成离线验证，再经授权测试真实交付。逐个确认其余 CLI 的兼容性。未验证的工具不显示为可用。
