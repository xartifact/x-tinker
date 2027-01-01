# x-tinker

Engineering event inbox and project registry.

x-tinker 汇集研发事件。SDK 上报应用异常，GitHub Webhook 推送 PR、Issue 和已完成的 Actions 执行。外部 Agent 可用 CLI 查询事件和管理项目，使用自身的工具调查和处理。

## 产品定位

研发事件收件箱将仓库活动、CI 执行和运行时错误放在同一个工作台。开发者可以查看仓库与提交，判断哪些事件需要进一步调查。

[潜在需求清单与首轮验收场景](requirements.md)

[生态接入、x-cart 任务补录与共享组件评估](ecosystem-connect.md)

## 管理端认证

[Git 凭据管理与部署说明](credentials.md)

升级前请在服务端配置独立的高强度随机令牌 `X_TINKER_ADMIN_TOKEN`，并重启服务。未设置时管理接口返回 503。健康检查、SDK 上报和各签名回调保持原有接入方式。远程访问请使用 HTTPS。

控制台用该令牌登录，仅在当前页面内存中保存，刷新或退出后须重新登录。CLI 从同名环境变量读取令牌，向指定的服务地址发送 Bearer 凭据，请仅使用可信地址。轮换令牌后重启服务，更新 CLI 环境变量并重新登录。

## 本地开发

工作区包括 `apps/server`、`apps/ui` 和 `packages/*`。pnpm 负责安装、构建和 SDK 打包，Bun 运行服务端。开发环境需要 Node.js 22.12 或更新版本，以及 Bun 和根目录 `package.json` 指定版本的 pnpm。

```bash
pnpm install --frozen-lockfile
export X_TINKER_ADMIN_TOKEN="$(openssl rand -hex 32)"  # 本地开发临时令牌
pnpm dev
pnpm typecheck
pnpm build
```

服务端按环境变量 `PORT`、配置文件 `server.port`、默认值 3200 的顺序选择监听端口。使用自定义端口时，在启动 Vite 的终端也设置同一 `PORT`。Compose 固定容器内端口为 3200，通过宿主机环境变量 `PORT` 调整映射。

Vite 默认在 `http://localhost:5173` 提供控制台，并把 API 请求代理给 Bun 服务。控制台首页显示运行时错误。桌面侧栏和移动底栏可直接打开仓库事件、工作队列、项目和系统设置。项目、错误、仓库事件及工作队列通过 `?projectId=` 传递当前项目。未开启派发时，可从工作项提示进入对应项目配置执行环境。首次访问默认使用简体中文，登录前后均可切换英文，语言偏好保存在当前浏览器。

运行时错误可在全部保留事件中按项目名、项目 ID、错误类型、消息、源文件或文件与行号搜索。搜索词最多 256 个字符，百分号和下划线按原文匹配。修复结果取最新记录，分组计数仅包含匹配事件。展开分组会保留筛选条件。升级时前端和服务端一起更新，运行时分页请求使用 POST 传递搜索词。

从运行时异常或队列点击“查看工作项”可直达 `/work/<工作项 ID>`，查看原始堆栈、提交、进度和操作历史。复制链接只携带工作项路径和当前项目范围，访问仍需管理员登录。浏览器无法自动复制时可从选中的地址框手动复制。队列的来源和状态、仓库事件的类型和结果保存在页面地址中，重新登录或从详情返回可继续筛选，点击“清除筛选”恢复全部记录。

### 项目命名空间

在项目、运行时错误、仓库事件或工作队列顶部切换命名空间。选择“管理空间”，输入名称并创建。当前标签页会切到新空间，刷新后保留选择。新建项目归入当前空间。在“全部项目”视图创建的项目归入默认空间。

项目 ID 在所有空间中唯一。粘贴仓库地址或输入名称后，如果自动生成的 ID 已被占用，系统会标明占用空间并添加数字后缀。点击 ID 可自行修改，也可选择“恢复自动生成”。如果提交时 ID 刚被占用，原输入会保留。选择建议 ID 或修改后再次创建。

如果提交后未收到确认，控制台会按原 ID 核对。「重试」只查询记录。找到同一空间的项目后，可以选择「查看项目」核对仓库地址，也可以返回草稿。若暂未查到，先核对原 ID 再提交，以免重复接入。

要整理已有项目，在“管理空间”中选择来源空间，勾选项目，选择目标空间并移动。使用“全选匹配项”可分多次筛选并追加选择，每批最多 500 项。“取消选择匹配项”只取消当前筛选中的项目。筛选隐藏的已选项目也会移动，提交前可用“核对已选”查看完整清单。如果其他管理员已移动其中的项目，整批操作会被拒绝，请在刷新后的列表中重新选择。

项目 ID 全局唯一，移动保留仓库、事件、工作项和执行策略。自定义空间可以重命名，只有空空间可以删除。默认空间保留，未登记的事件和未绑定任务在“全部项目”中查看。

打开其他空间的项目链接时，选择“切换并打开”会保留原链接和筛选条件。“留在当前空间”会清除链接里的筛选条件。只含工作项编号的链接若在当前空间找不到，可选择“在全部项目中重试”。这会改变当前标签页的空间范围。

未绑定的 x-cart 任务没有所属项目。在工作队列按来源选择“未绑定的 x-cart 任务”，再选择“在全部项目中查看”。状态筛选会保留，项目和当前空间的搜索词不会带到全局队列。

运行时分组链接依赖其中一条事件。事件被清理或移出所选范围时，控制台会提示返回分组。仅含分组编号的链接可切到全部项目重试。若事件仍在当前范围而筛选后没有结果，可调整搜索词或修复状态。

CLI 中每条命令都需单独指定空间。项目编辑和移除、事件与工作项详情、修复查询与创建、操作历史、批准、拒绝、派发和重试都支持 `--namespace`。省略时查看全部项目。未绑定任务使用 `work list --unbound`，不能同时指定空间。

在具体空间操作时，服务端会在提交时核对当前归属。如果刷新统计时发现项目已经移走，请点击“刷新项目列表”。当前链接含项目编号时，可继续定位到新空间。项目移出后，旧页面无法继续审批或覆盖设置。请复制需要保留的草稿，点击“查看最新内容”并核对目标空间。项目移动不会取消已受理的执行任务。CLI 的 `project update --namespace` 指定操作范围，移动项目仍在“管理空间”完成。工作项操作可同时使用 `--if-version` 核对审批版本。

命名空间是管理员的数据视图。服务端在分页和分组前按项目归属过滤。管理令牌仍能查看所有空间。系统设置、凭据管理、Worker 和数据清理仍为全局操作。需要不同人员的独立访问权限时，请使用各自独立的服务、管理令牌和存储。

```sh
x-tinker namespace list
x-tinker project list --namespace default
x-tinker project create personal-demo --namespace "$SPACE_ID"
x-tinker event list runtime --namespace "$SPACE_ID" --grouped
x-tinker event list repository --namespace "$SPACE_ID"
x-tinker work list --namespace "$SPACE_ID"
x-tinker project show personal-demo --namespace "$SPACE_ID"
x-tinker event show runtime "$EVENT_ID" --namespace "$SPACE_ID"
x-tinker event result "$EVENT_ID" --namespace "$SPACE_ID"
x-tinker work show "$WORK_ITEM_ID" --namespace "$SPACE_ID"
x-tinker work history "$WORK_ITEM_ID" --namespace "$SPACE_ID" --page
```

系统设置按授权与节点、服务与数据、可选集成分组。展开分区后可复制地址，在重新登录后定位到同一分区。接收实例可筛选连接或仅查看待处理项。收起 Worker 管理会暂停轮询，重新展开时自动更新状态。


工作项批准后若提示尚未派发，请先检查工作项中的阻塞原因。加入 Worker 队列后可在执行进度中查看领取情况。操作结果未确认时先刷新核对，以免重复操作。

### 控制台回归

在装有 Docker、Node.js、Bun、Python 3、flock、Playwright Core 和 Chromium 的 Linux 主机上运行 `node scripts/test-console.cjs <本地镜像名>`。脚本用一次性容器测试登录、项目创建、异常上报、审批、键盘切换、请求失败恢复、三档宽度和临时 Worker 终端配对及撤销，退出时删除容器。可用 `PLAYWRIGHT_CORE` 指定模块路径，`CHROMIUM` 指定浏览器可执行文件，`AXE_CORE` 指定本地 axe.min.js 以启用 WCAG 自动检查，`UI_SHOTS` 指定已有截图目录。开发时可将 `UI_DIST` 指向构建后的前端目录。

## 管理项目

在 **项目** 页面新增、搜索或编辑项目。项目 ID 用于 SDK 的 `projectId` 和 Webhook 仓库绑定。可从项目直接打开已经按其 ID 筛选的运行时错误和仓库事件。移除项目只移除配置，历史事件保留。

仓库地址用于记录项目来源。事件按项目 ID 归档，分支和提交由事件负载提供。独立 Worker 自行下载源码，不使用项目的本地源码路径。项目验证命令留空时，Worker 使用节点策略中的 verify 命令。填写时必须与节点策略完全一致，否则节点拒绝执行。外部执行端可接收本地源码路径与验证命令。Docker Compose 使用独立的 `tinker_config` 卷保存配置，事件数据库使用 `tinker_data` 卷。旧配置可直接读取，保存时会清理旧模型和 Agent 配置字段。

## 新建项目与系统设置

在「项目」中输入项目名称或粘贴仓库地址即可新建。系统自动生成项目 ID，创建前可修改。粘贴地址会填入仓库信息，GitHub 授权与事件绑定仍需单独完成。创建后可按需设置事件来源、CI 失败策略和源码验证方式。

「系统设置」集中管理服务端口、事件保留与清理、共享执行环境。共享执行环境包含 x-arbiter 节点地址、运行根目录和执行工具。新项目默认不派发。x-artifact 生态集成按项目启用。创建后在「可选集成」绑定 x-cart 产品，在「修复策略 → 执行环境」选择独立 Worker 或 x-arbiter。修改共享环境会影响所有选择它的项目。清空共享环境后，这些项目将暂停派发，重新配置后仍沿用该选择。

## 独立 Worker

[运行手册](native-worker.md) 包含节点配对、项目授权、源码缓存、Agent 隔离、发布确认、故障恢复与 GitLab / Gitea 配置。

## 使用 x-arbiter 派发 CI 修复

[工作项委托与 Agent 执行设计草案](execution-design.md) 描述本机执行与 x-arbiter 的统一接口。以下协议仅适用于 x-arbiter。

共享环境使用 `server.execution` 中的 `arbiterUrl`、`runRoot` 和 `harness`（`omp`、`pi`、`codex` 或 `grok`）。项目通过 `executionMode` 选择共享环境（`shared`）、停用派发（`off`）或已有的独立环境（`custom`）。未指定模式的旧项目继续使用原有的项目级配置，可在系统设置中维护。

`ciFix` 为 `draft_pr`，且这三项与 `X_TINKER_ARBITER_TOKEN`、`X_TINKER_DISPATCH_SECRET` 都齐全时，CI 失败会派发一次修复：x-tinker 把已批准的条目原子地移到 `running`，POST 到节点的 `/v1/dispatch`，只等一个 run id。节点明确返回 HTTP 400 和 `bad_request` 时，条目回到 `approved` 并记录原因。收到 409 或响应丢失时，按原尝试 ID 查询。结果不确定时保持 `running`，不会自动重发。

同一 CI 失败以不同投递编号重发时，保留已有审批决定和派发结果。GitHub 和 Gitea 使用运行编号与 `run_attempt`，GitLab 流水线使用编号与 `finished_at`。平台未提供尝试编号或完成时间时，无法可靠区分相同运行编号下连续失败的两次尝试。升级前的工作项会参考保留的已验签失败事件。若原记录已清理且工作项缺少尝试标识，首次同编号失败保留原决定，确认是新尝试后可使用新的运行编号重新触发。节点拒绝派发后，请核对配置再手动派发。

GitHub 事件与待派发标记一起入库后立即响应，重启时恢复尚未领取的条目。节点明确拒绝后可从工作项页面或 `x-tinker work dispatch <id> --if-version <decisionVersion>` 手动派发。超时或响应不确定时保留 `running`。服务立即按本次 `attemptId` 查找原运行，禁止自动重发。确认失败后可用 `x-tinker work retry <id> --if-version <decisionVersion>` 重试，旧运行 ID 与错误记录保存在历史运行中。每次操作前用 `x-tinker work show <id>` 核对内容并取得当前 `decisionVersion`。

节点在自己的 run root 下创建 git worktree，harness 只改这个 worktree。运行结束后由节点上的 host 脚本验证、提交、只推送 `x-tinker/fix/<work-item-id>`，并开一个以失败分支为基线的草稿 PR。x-tinker 不持有 harness 流、不克隆、不提交、不推送，Git 凭据和 `gh` 都留在节点上。

```bash
export X_TINKER_ARBITER_TOKEN='<node service token>'
export X_TINKER_DISPATCH_SECRET='<shared hmac key>'
export X_TINKER_PUBLIC_URL='https://<tinker-host>'    # 回调地址的基址
```

容器也可设置 `X_TINKER_ARBITER_TOKEN_FILE` 和 `X_TINKER_DISPATCH_SECRET_FILE`，分别指向服务令牌与回调签名密钥。每项只能配置文件或直接值之一。请将专用目录只读挂载，使用绝对路径和不超过 8192 字节的单行文件。派发前读取两项，读取失败不会领取任务。恢复配置后手动派发。对账和回调分别重新读取当前令牌和签名密钥。节点仍用派发时的密钥签名，轮换前应等在途任务结束。若旧签名已被拒绝，支持查询的节点可通过对账恢复结果。独立 Worker 无需这两项。

节点成功时回传 `runId`、`prUrl` 和 `commitSha`，失败时回传 `runId` 和非空 `error`。仅有运行 ID、错误为空或失败信息混有提交 SHA 的回调返回 HTTP 400，工作项继续等待明确结果。派发、回调与对账的错误文本会遮盖当前可读取的服务令牌、回调密钥和 Bearer 值，再截取前 4096 个字符。节点仍需自行清除其他敏感数据。

启用 x-arbiter 时，先保存项目和节点配置，再在执行环境中选择节点。控制台与 `projects.update` 会检查已保存的节点。派发前再次使用服务令牌访问 `GET /v1/dispatch/capabilities`，要求节点返回非空 `nodeId`、`dispatchVersion: 1`，且 `features` 包含 `durable-idempotency`、`attempt-lookup`、`run-lookup` 和 `node-binding`。检查失败不会启动新运行，升级或恢复授权后可重新检查。旧配置保留，已有运行仍可回调。

在执行环境中保存节点时会固定节点 ID。旧配置尚未固定身份时，建议在升级后重新保存一次。每次新派发都会保存当时的节点 ID，提交与查询均发送 `X-Tinker-Expected-Node-Id`。同一地址更换节点后，已绑定项目暂停新派发，原运行仍按原身份核对。管理员应为每个节点设置不同且稳定的 ID。

新运行的签名回调须匹配 `nodeId`、`workItemId`、`attemptId` 和 `runId`。若运行 ID 尚未入库且其余三项匹配，返回 HTTP 425 和 `Retry-After: 2`，节点可稍后重投。重复回调和后台查询共用结算事务。

可选的 x-arbiter 节点需要支持 `GET /v1/dispatch/attempts/:attemptId` 和 `GET /v1/dispatch/runs/:runId`，两者使用派发服务令牌。先升级节点，保留节点状态目录中的 `dispatch.sqlite`，再升级 x-tinker。启动时和每轮结束 30 秒后，x-tinker 最多并发查询四项，核对项目当前节点、工作项、尝试和运行 ID。已完成的结果与签名回调共用一次状态更新。旧节点不支持查询、节点中断或结果未知时，工作项显示提示，仍可接收原回调。确认节点恢复后系统自动消除提示。显式重试生成新的尝试 ID。

用 `scripts/test-arbiter-dispatch.sh /path/to/x-arbiter` 验证跨仓库对账。两边需先安装依赖。脚本分别验证 Issue、运行时和 CI 修复，覆盖迟到的仓库绑定及 CI 重跑通过后找回已交付的 PR。三种场景均借用 arbiterd 的测试环境，在临时 Git 仓库中运行模拟 Agent 和 gh，截留回调，先投递模拟的 GitHub 签名关闭事件，再通过真实网关查回结果，验证工作项直接进入 `pr_closed`。不会发布真实 PR。

要验证真实 Codex 委托，在 Linux 上安装 Git、Bun 和可用的 bubblewrap，准备已登录的 Codex（使用 `$CODEX_HOME/auth.json`，默认目录为 `~/.codex`）和已安装依赖、支持上述派发能力的 x-arbiter dev/next 工作区。以下命令会使用账号额度，需允许访问模型服务。请仅在可信的两个工作区中运行，沙箱会只读挂载该账号的认证文件。

```sh
CODEX_BIN=/absolute/path/to/codex bun --conditions=source scripts/test-arbiter-codex.mjs --codex /path/to/x-arbiter
```

`CODEX_BIN` 指向独立可执行文件，默认使用 `~/.codex/packages/standalone/current/bin/codex`。脚本在本机启动临时网关，经签名 Issue 和审批调用原生 `/v1/dispatch`，不启动 Worker。Codex 修改一道加法样例，主机比对内容并提交到临时裸仓库。只有草稿 PR 发布使用模拟 gh。脚本核对签名回调、重复投递、分支 SHA 和未变的主分支，结束后删除临时目录。不会修改生产配置或向 GitHub 推送。

结果由节点签名回调到 `POST /api/dispatch/callback`，请求头 `X-XTinker-Signature-256` 是原始请求体的 HMAC-SHA256。签名不对返回 `401`；不是已存 run id 的回调被忽略；同一结果重复回调返回 `200` 且不改状态。成功结果须包含原仓库的 HTTPS PR 或 MR 链接及完整提交 SHA。带凭据、查询参数、错误仓库或与失败信息冲突的成功回调返回 400，工作项继续等待有效结果。脚本或 Agent 报告失败时置为 `failed`。

## 接收 Issue 与 x-cart 任务

默认人工审批。GitHub 可额外配置可信 Issue 自动批准。已绑定仓库的 Issue 事件生成工作项，GitHub.com 的键为 `issue:<repositoryId>:<number>`，标题、正文和仓库默认分支都取自事件负载。`opened` 和 `reopened` 建出或刷新 `received` 条目，`edited` 只更新标题、链接和正文，`closed` 只把 `received` 或 `approved` 置为 `rejected`；`running` 和 `pr_open` 不受影响。批准一个 Issue 走与 CI 相同的派发路径，但请求里不带 `commitSha`，节点取 `origin/<默认分支>` 的 HEAD 建工作树，修复分支仍是 `x-tinker/fix/<work-item-id>`。`ciFix` 只决定 CI 失败怎么处理，不影响 Issue。

在工作项来源筛选中选择“未绑定的 x-cart 任务”，可按产品 ID 重新匹配或手动指定项目。绑定不会改变审批状态。仅唯一匹配时允许自动绑定。旧数据没有产品 ID 时需要手动选择。

工作项内容或状态改变后，即使随后恢复原值，旧的 `decisionVersion` 也会失效。收到 409 时请重新查看工作项，核对后使用最新版本。

页面使用当前查看的工作项版本提交绑定。任务在选择项目后发生变化时，服务端返回 409，页面刷新任务并重置选择。CLI 中可先执行 `x-tinker work show <工作项ID>`，核对产品和任务，再带上返回的 `decisionVersion` 绑定。

```bash
x-tinker work bind <工作项ID> --project <项目ID> --if-version <decisionVersion>
```

省略 `--project` 会按产品唯一匹配。兼容旧客户端的无版本请求以服务端收到请求时读取的内容为准，无法识别用户查看后、提交前的变更。

```bash
x-tinker work list --unbound
x-tinker work bind <id>
x-tinker work bind <id> --project <project-id>
```

项目的 `xcartProductId` 把一个 x-cart 产品绑定到本项目。「可选集成」保存时会核对打开窗口时的产品 ID。若绑定已改变，请重新打开面板核对。若其他项目已使用目标 ID，面板会列出冲突项目。可解除多余绑定，保留唯一接收项目。

CLI 先用 `x-tinker project show <项目ID>` 核对当前绑定。下例为隔离测试项目的首次绑定、改绑和解除绑定。

```bash
x-tinker project update demo --if-xcart-product "" --xcart-product PROD-101
x-tinker project update demo --if-xcart-product PROD-101 --xcart-product PROD-102
x-tinker project update demo --if-xcart-product PROD-102 --xcart-product ""
```

`--if-xcart-product` 的空串表示要求项目当前未绑定。原值不一致或目标已被其他项目使用时，整次更新失败。兼容旧客户端的无条件写入仍可产生重复绑定。共享环境切换前请再运行签名预检。

发送端需在任务状态提交后 POST 到 `/api/xcart/tasks`，请求头 `X-XCart-Signature-256` 是原始请求体的 HMAC-SHA256 十六进制，密钥是接收端的 `X_TINKER_XCART_WEBHOOK_SECRET`。

```bash
export X_TINKER_XCART_WEBHOOK_SECRET='<shared hmac key>'
```

只有 `status` 为 `todo` 才建条目，且一定是 `received`；其他状态只更新已有条目，把 `received`、`approved` 或 `rejected` 置为 `superseded`。同一产品的拒绝决定在本轮待办内有效。只有收到离开 `todo` 的通知，接收端才能区分下一轮待办与本轮重投。没有对应条目时非 `todo` 状态返回 `200` 不做任何事。签名错误返回 `401`。任务的 `productId` 为 `null`，或没有、或有多于一个项目绑定该产品时，返回 `202`，条目保留但 `projectId` 为空。批准 x-cart 条目只记录决定，不派发。同一轮待办重复投递时，人工绑定优先。自动匹配按当前配置重新计算，归属变化会撤销旧审批。同轮相同内容和项目的重复投递保留审批版本。先修改再还原或重新进入待办后，即使内容和时间戳相同，旧版本也会失效。已被取代的任务重新进入 `todo` 时沿用原工作项 ID，按当时的产品绑定重新确定项目并恢复待审。若产品无匹配或有多个匹配，工作项进入未绑定列表，上一轮的手动选择不再沿用。已批准待办的标题、链接或产品有变化时，工作项恢复为待审，旧版本无法再次批准。发送端只在状态变更和认领时通知，单独编辑标题不会立即触发同步。

## 接入 GitHub 仓库

在服务端设置连接和仓库绑定。仓库 ID 使用 GitHub 的数字 `repository.id`，以字符串填写，项目 ID 使用 x-tinker 中的项目标识。将 Webhook 密钥存入 `secretEnv` 指定的环境变量。以下示例使用 Docker Compose 默认传递的 `GITHUB_WEBHOOK_SECRET`，GitHub Enterprise Server 可通过 `instanceUrl` 指定实例的 HTTPS 地址。

```bash
export X_TINKER_WEBHOOK_CONNECTIONS='[{
  "id": "github-main",
  "provider": "github",
  "secretEnv": "GITHUB_WEBHOOK_SECRET",
  "repositories": [{ "repositoryId": "123456", "projectId": "x-herald" }]
}]'
export GITHUB_WEBHOOK_SECRET='<your-webhook-secret>'
export X_TINKER_WEBHOOK_PUBLIC_URL='https://<webhook-host>'
```

1. 重启 x-tinker。在 GitHub 仓库的 Webhook 设置中，将 Payload URL 设为 `https://<host>/api/webhooks/github-main`，Content type 选 `application/json`，填入相同的 Secret。
2. 订阅 **Pushes**、**Pull requests**、**Issues** 和 **Workflow runs**。对外入口只转发到 Webhook 路径。管理控制台和 `/trpc` 留在受信网络内。
3. 在 **项目** 页面选择项目，复制接收地址或打开 GitHub 的 Webhook 设置。GitHub 的签名 Ping 验证通过后，项目显示最近验证时间。实际推送、PR、Issue 和 Actions 执行可在 **仓库事件** 查看。一次 push 记录分支或标签的头部提交；删除引用没有提交 SHA。失败、超时或启动失败的执行标为 **需要关注**。普通推送不标为需要关注。

Webhook 按连接验签并校验仓库绑定，单次接收上限为 2 MiB。事件成功落库返回 `202`，相同投递 ID 重投返回 `200`，已签名的测试 ping 返回 `204`。仓库事件直接进入收件箱。GitHub 未成功投递时可从仓库的 Recent Deliveries 手动重投。 [GitHub Webhook 验签](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) · [失败投递处理](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)

运行接入回归测试。

```bash
pnpm build
pnpm --filter @xartifact/x-tinker-server test
```

## CLI 和 Agent Skill

在仓库中直接运行 CLI。x99 使用私网管理地址。

```bash
export X_TINKER_URL=https://tinker.example.org
pnpm tinker health
pnpm tinker project list
pnpm tinker connection list --project x-herald
pnpm tinker event list repository --project x-herald --kind ci_run --needs-attention
pnpm tinker skill install
```

CLI 也可打包给其他 Agent 主机使用。目标主机需要 Bun，并通过 pnpm 安装本地归档。

```bash
pnpm --filter @xartifact/x-tinker-cli pack
pnpm add -g /path/to/xartifact-x-tinker-cli-0.1.0.tgz
x-tinker skill install
```

`x-tinker --help` 列出项目登记、连接查询和运行时错误查询命令。服务命令默认连接 `http://127.0.0.1:3200`，可用 `--url` 覆盖环境变量。Skill 默认安装到 `~/.agents/skills/x-tinker/SKILL.md`，也可用 `--dir` 指定 Skill 根目录。 [x-tinker Skill](../packages/cli/skills/x-tinker/SKILL.md)

## 分页、异常分组与修复

事件和工作项列表默认返回数组。加 `--page` 返回 `items` 与 `nextCursor`，后续请求保持相同筛选条件，用 `--cursor` 传入上页的游标。每页最多 200 条，游标为 `null` 表示末页。工作项按更新时间排序，处理期间发生变更时请刷新首页。

工作队列和仓库事件支持编号精确搜索。单独输入 `#9` 查找 Issue 或 PR，输入 `!9` 查找 GitLab MR。工作项匹配来源 Issue 或当前交付链接。不同仓库可以有同一编号，可配合项目筛选。

其他 `--search` 查询在分页前按字面内容搜索，忽略大小写。工作项支持标题、ID、分支、提交、工作流和链接。仓库事件支持标题、仓库、编号、分支、标签、提交和链接。运行时错误支持消息、错误类型、项目与源文件。控制台及 CLI 使用请求正文传送搜索词。命令行参数可能出现在本机历史记录中，请勿粘贴密钥。

```bash
x-tinker work list --search 'fix/login' --status received
x-tinker event list repository --search '#9' --kind issue
x-tinker event list runtime --search 'main.ts:7'
x-tinker work list --page --status received
x-tinker work list --cursor "$NEXT_CURSOR" --status received
x-tinker event list runtime --project my-app --grouped
x-tinker event list runtime --group-event "$EVENT_ID"
x-tinker event repair "$EVENT_ID"
x-tinker event result "$EVENT_ID"
x-tinker work history "$WORK_ITEM_ID"
```

在运行时错误页选择“按异常分组”，可以查看同一项目、异常类型和文件行的次数与首末时间。缺少位置时按堆栈或消息区分。新事件使用上报时间，历史数据缺少标准化时间时使用接收时间。点击次数展开原始事件。

异常详情中可为已登记项目创建待审批修复。每个事件只关联一个工作项，重复创建返回已有条目。SDK 应提供 `repository.owner`、`name`、完整的 40 位 `commitSha` 与 `branch`。SHA 接受大小写十六进制，事件保留原文，执行端收到小写值。请提供实际分支名，例如 `main` 或 `release/1.2`。不能填写 `HEAD`，各路径段不能为空、以点开头或以 `.lock` 结尾。批准后仍需通过仓库与版本检查才能派发。详情显示新工作项的状态、失败原因、PR 和提交，同时保留旧修复记录。

服务端为独立 Worker 和可选的 x-arbiter 执行记录固定已核验的仓库 ID。若异常创建时还没有签名回执，派发事务会补齐与项目和仓库地址匹配的唯一 ID。无 Webhook 的项目仍可按已登记地址和提交执行。独立 Worker 排队后首次出现绑定时，旧尝试会停止，管理员核对后可手动重试。已有绑定失效、变更或出现多个匹配时，请先核查仓库身份，避免向错误仓库发布。

控制台的操作历史默认显示最近 10 条，选择“加载更早记录”可向前翻页。CLI 的 `work history <id>` 保持完整时间顺序，添加 `--page`、`--limit` 或 `--cursor` 则按最新记录在前返回分页结果。每页最多 100 条，下一次使用同一工作项及上页的 `nextCursor`，返回 `null` 即到末页。

操作历史从升级后开始记录。项目归属发生变化时，历史显示变更前后的项目 ID，空项目显示为“未绑定”。同一次操作引起的状态变化显示在同一条记录内。旧记录缺少项目变更信息时不推测历史归属。收到 x-cart 待办更新时，历史会列出变更的字段名（标题、链接、产品），不保存这些字段的原值或新值。已批准任务退回待审时，可在同一条记录看到原因。重复投递相同内容不会新增记录。由于当前使用共享管理令牌，操作人按管理员、系统、事件推送和节点回调区分。原因使用固定分类，操作历史不复制事件正文、凭据或外部日志。

## CI 工作项关联

GitHub、Gitea 事件提供工作流 ID 时，按仓库、分支、工作流 ID 和提交 SHA 关联修复。同一提交在多个分支上失败时，每个分支单独审批。升级前的工作项只有在原分支匹配时才会沿用。名称相同的两条工作流独立审批，改名后仍接续原工作项。工作台显示运行编号，便于对照平台记录。没有工作流 ID 的事件仍按名称关联。

升级时，旧工作项只有在已保存的投递中能核对原运行编号、链接、提交和工作流 ID 时才接续。缺少可核对的记录时保留原项，需人工确认，避免将批准决定转给同名工作流。

Gitea 外部提交状态与同名 Actions 工作流分别审批。即使工作流没有 ID，成功回调也只取消对应来源的修复。升级后，系统在收到相关事件时按原提交链接识别旧状态工作项，保留其编号和审批记录。

事件页按已加载的投递分组。推送记录按提交和完整引用分组，同一提交的不同分支与同名标签分别显示。GitLab 需要订阅 Tag Push Hook 才能接收标签推送。Push 接口保留原来的 `branch` 字段，标签推送额外提供 `tag`，包括删除标签。旧版 `tagged` 记录可识别为标签，旧版删除记录缺少引用类型，无法追溯区分。

CI 优先展示最高尝试次数，同次重试按平台时间判断。PR 和 MR 优先展示已合并状态，其余按平台更新时间判断。时间缺失或相同时沿用接收顺序。GitHub 审查单独显示审查编号，撤销或编辑后，迟到的原始审查不会覆盖失效状态。展开可查看其他投递和接收时间。

GitLab 标签流水线和作业在事件页显示为“Git 标签”。系统通过流水线的 `object_attributes.tag`、作业的 `tag` 或 `refs/tags/` 前缀识别标签。即使名称和提交与分支相同，标签失败也只记录事件，标签成功不会取消分支修复或清除 MR 的失败提示。升级前已按分支保存的事件不会自动改写。

同一仓库、分支、工作流和提交的 CI 重跑成功后，排队的独立 Worker 修复不再可领取。正在准备、编辑、验证或等待确认的 Worker 会在下次上报时收到取消信号。被取代的修复不能重试。发布阶段可能已经写入远端，系统保留此次执行并接收实际结果，不自动回滚。后续新的失败可以再次生成待处理请求。

## 事件清理

在“设置”中保存事件保留天数。默认值 0 禁用清理，正整数按接收时间计算。清理只在手动确认后执行。先预览运行时和仓库事件数量，核对后可在页面确认或使用 CLI。

```bash
x-tinker retention preview > preview.json
cat preview.json
# 核对保留期、截止时间与两类数量后手动执行
x-tinker retention apply --preview-file preview.json --confirm
```

清理覆盖全部项目。控制台和新版 CLI 的预览文件模式会核对保存的天数和两类事件数量，变化时需重新预览。核对的是数量，不锁定具体事件 ID。旧版 `--cutoff` 参数仍可用，仅校验截止时间和引用关系。执行时重新检查当前保留期及引用关系。关联工作项或旧修复结果的运行时事件、活跃工作项引用的仓库事件、工作项及操作历史都会保留。活跃工作项的来源 Issue、关联 PR/MR、基线和产出提交相关事件受保护。已关闭但尚未合并的 PR/MR 仍可重开，系统会保留其关闭、重开和合并事件，以及产出提交的 CI 汇总事件。合并后，若没有其他活跃工作项引用，下次清理可移除这些过期记录。GitLab、Gitea 的仓库 ID 按平台和实例区分。清理后保留投递标识和已撤销的 GitHub 审查标识，避免重复处理。

## 接入自托管 GitLab 与 Gitea

先在 x-tinker 登记项目，确认远程地址的实例、所有者和仓库路径与平台一致。新建项目无需填写 Webhook 密钥。接收事件只需要在服务端设置连接，无需向 x-tinker 提供个人访问令牌。

以下两个连接分别绑定不同实例上的仓库。请将条目追加到现有 `X_TINKER_WEBHOOK_CONNECTIONS` 数组，保留其他连接。通过服务的环境配置分别注入 `LAB_HOOK_SECRET` 和 `TEA_HOOK_SECRET`，然后重新加载服务。

```json
[
  {
    "id": "lab",
    "provider": "gitlab",
    "instanceUrl": "https://gitlab.example.org",
    "secretEnv": "LAB_HOOK_SECRET",
    "repositories": [{"repositoryId": "42", "projectId": "team-api"}]
  },
  {
    "id": "tea",
    "provider": "gitea",
    "instanceUrl": "https://git.example.org",
    "secretEnv": "TEA_HOOK_SECRET",
    "repositories": [{"repositoryId": "42", "projectId": "personal-web"}]
  }
]
```

`instanceUrl` 只填 HTTPS 源地址，可包含端口。GitLab 使用项目数字 ID，Gitea 使用仓库数字 ID，均以字符串填写。在对应仓库添加 JSON Webhook，将下表中的主机名换成平台可访问的接收服务域名。

| 平台 | 回调地址与密钥 | 建议订阅 |
|---|---|---|
| GitLab | `https://tinker.example.org/api/webhooks/lab`，Secret token 与 `LAB_HOOK_SECRET` 一致 | Push、Tag Push、Issue、Merge Request、Pipeline、Job |
| Gitea | `https://tinker.example.org/api/webhooks/tea`，Secret 与 `TEA_HOOK_SECRET` 一致 | Push、Issues、Pull Request、Status，以及实例支持的 Workflow Run 和 Workflow Job |

在「仓库事件」核对来源链接、分支和提交。使用默认审批策略时，新建 Issue 产生一个待审批工作项。编辑更新内容，关闭会撤销尚未执行的工作项，重开后恢复待审批。原样重投不会创建第二项。认证失败返回 `401`，未绑定仓库返回 `403`。排查时请保留平台的原始请求体、投递标识与验签请求头。

### 在临时实例复测

在装有 Docker、Bun、Python 3、Git、OpenSSL、bubblewrap 和 flock 的 Linux 主机上先执行 `pnpm install --frozen-lockfile` 与 `pnpm build`。GitLab 测试还需要宿主机提供 `gitlab-runner`。从仓库根目录运行以下命令。

```bash
pnpm test
python3 scripts/test-gitea-worker.py
python3 scripts/test-gitlab-worker.py --mr-pipeline
```

两个脚本启动独立平台和临时私有仓库。测试转发器取平台发出的第一份 Issue 请求，先替换认证字段，再发送原始请求两次，预期依次为 `401`、`202`、`200`。随后验证编辑、关闭、重开、审批、验证失败后重试、草稿和 CI 回流。默认用本地测试程序模拟 Agent 编辑，平台、Git 操作及 Webhook 投递均实际执行。GitLab 测试需要等待数据库迁移和 Runner 启动。


## 事件架构

| 模块 | 职责 |
|---|---|
| `apps/server` | 接收 SDK 和仓库事件，提供项目与事件查询 |
| `apps/ui` | 展示项目、连接状态、仓库活动和运行时异常 |
| `packages/cli` | CLI 及可安装的 Agent Skill |
| `packages/sdk` | 捕获并上报应用异常 |
| `packages/shared` | 事件契约与项目配置 |
| `packages/db` | 保存事件、Webhook 验证状态和历史修复记录 |

运行时错误由 `POST /api/events` 校验并写入数据库，返回 `202 Accepted` 和事件 ID。历史修复结果可在 **运行时错误** 查看。模型、源码访问和修复执行由外部 Agent 的环境负责。

## 集成方式

### 项目 A 集成 SDK

```ts
import { captureUnhandledErrors } from '@xartifact/x-tinker-sdk';

captureUnhandledErrors({
  serverUrl: 'http://x-tinker:3200',
  projectId: 'my-app',
});
```

SDK 的 `sampleRate` 取 0 到 1，默认 1。每次请求的 `timeoutMs` 默认 3000 毫秒，最大 60000 毫秒。`maxRetries` 默认 2，最大 5。网络故障、超时或 HTTP 408、425、429、500、502、503、504 会触发有限退避重试。一次上报只采样一次，重试复用同一事件 ID。关闭重试可设为 0。

### Hono 应用中间件

```ts
import { createHonoErrorMiddleware } from '@xartifact/x-tinker-sdk';

app.use('*', createHonoErrorMiddleware({
  serverUrl: 'http://x-tinker:3200',
  projectId: 'my-app',
}));
```

### 环境变量

```bash
# 必须
X_TINKER_URL=http://x-tinker:3200
X_TINKER_PROJECT_ID=x-herald
```

## 技术栈

| 层 | 技术 |
|---|---|
| 运行时 | Bun 1.x |
| 服务端框架 | Hono 4 |
| API 层 | tRPC 11 |
| 前端 | React 19 + Vite + TanStack Router |
| UI 组件 | shadcn/ui (Radix + Tailwind v4) |
| 图标 | lucide-react |
| 数据库 | PGlite (嵌入式 PostgreSQL) |
| ORM | Drizzle ORM |
| 容器化 | Docker + docker-compose |

### x-cart 双端部署验收

在已安装依赖且含 `apps/server/src/lib/task-webhook.ts` 的 x-cartographer 工作副本上执行 `scripts/test-xcart-webhook.sh /path/to/x-cartographer`。脚本使用临时 PGlite、真实网关状态与认领路由、随机签名密钥和独立 Compose 接收端。覆盖错误签名、已绑定项目、认领和未绑定产品，不读写运行中任务板。

共享部署时，发送端镜像须包含任务状态发送模块。配置 `X_CARTOGRAPHER_TASK_WEBHOOK_URL` 为接收服务的 `/api/xcart/tasks` 地址，并令 `X_CARTOGRAPHER_TASK_WEBHOOK_SECRET` 与接收端 `X_TINKER_XCART_WEBHOOK_SECRET` 使用同一个无首尾空白的随机值。按产品 ID 唯一绑定项目。发送失败不会回滚已提交的任务状态。

任务状态投递的完整 JSON 请求体上限为 64 KiB。标题须为非空字符串，认领说明可省略。两者均可超过 1000 个字符。接收端不保存说明。请求体超限会返回 HTTP 413，发送端不会自动重试。

启用共享投递前，在能访问目标服务的环境中用候选发送端的配置执行只读预检。先在接收端完成项目绑定。仅在预检进程中注入候选 `X_CARTOGRAPHER_TASK_WEBHOOK_URL`、`X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE` 和发送端签名文件路径或密钥。下方示例中的工作空间、产品及项目均需替换为已授权值。多个绑定分别作为参数传入。

```sh
bun --no-env-file scripts/check-xcart-webhook.ts WS-000:PROD-004=x-tinker
```

脚本要求 HTTPS，回环地址可用 HTTP。它将发送范围与参数逐项比对，向实际接收地址发送无任务内容的签名探测，先确认错误签名返回 401，再验证正确签名和本次随机值。任何一项失败均以非零状态退出。`unbound` 表示产品未绑定，`ambiguous` 表示多个项目绑定同一产品，`wrong_project` 表示绑定目标不符。旧接收端不支持此预检。预检不会创建或修改工作项，也无法确认发送端实际加载的版本或产品所属工作空间，仍需用授权测试任务验收状态流转。

共享环境切换前确认允许接收的产品范围。共享部署请使用带范围过滤的发送端，先设置 `X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE`，再启用发送 URL。例如 `WS-000:PROD-004` 只允许这个工作空间下的指定产品。多个授权对用英文逗号分隔。显式空串或任一格式错误会停止全部外发。省略该变量会沿用旧行为，发送所有产品的变更。旧版发送端会忽略这个变量，务必先用上方脚本验证候选版本。范围内未绑定产品仍返回 202 并保留条目。先部署接收端并设置 `X_TINKER_XCART_WEBHOOK_SECRET`，再部署含发送模块的 x-cartographer。给发送端注入同一密钥 `X_CARTOGRAPHER_TASK_WEBHOOK_SECRET`，将 `X_CARTOGRAPHER_TASK_WEBHOOK_URL` 指向接收端的 `/api/xcart/tasks`。使用授权测试任务验证进入和离开 todo 两次投递。需要暂停时清空发送端 URL 并重启发送端。发送端当前不会重试，切换期间应核对任务状态。

共享环境可以只读挂载专用密钥目录，在发送端设置 `X_CARTOGRAPHER_TASK_WEBHOOK_SECRET_FILE`，接收端设置 `X_TINKER_XCART_WEBHOOK_SECRET_FILE`。两个文件使用相同的随机单行密钥，大小不超过 8192 字节，使用容器内绝对路径。每端在文件和直接值中任选一种。配置冲突或文件不可读时，接收端返回 503，发送端跳过投递并记录告警。双端每次请求重新读取，支持在挂载目录内原子替换文件。轮换时暂停相关任务变更，更新两端后先验证一条授权任务。新旧密钥不同时生效，轮换期间丢失的通知需核对。

### 共享实例的管理鉴权和网络

启用 x-cart 时，CI 在拉取镜像前检查 Compose 渲染后的接收密钥配置。直接值全为空白、文件路径为相对路径，或同时指定两个来源都会中止发布。两项均为空时跳过接收端检查，独立 Worker 可照常部署。

使用 `X_TINKER_XCART_WEBHOOK_SECRET_FILE` 时，镜像拉取后、替换现有容器前，CI 通过 `docker-compose run --rm --no-deps` 创建一次性容器。它使用候选镜像、服务的运行用户和挂载，只调用应用的密钥读取函数。不会启动应用或依赖服务。文件缺失、权限不足、内容无效或检查命令失败时终止切换，保留原容器。排查时核对容器内路径、挂载目录和读取权限，避免打印密钥。直接注入密钥时跳过此文件检查。

配置接收密钥后，CI 在新容器内向 `/api/xcart/tasks` 发送未签名的空 POST。接收端应返回 401 和 `Invalid x-cart signature`。若预检后挂载或文件发生变化，接收端仍可能返回 503，发布作业会失败。此时新容器已经启动，应暂停投递，修正配置并重新部署，或按下文步骤回滚。此检查无法确认两端密钥相同，启用投递前仍需从发送端完成签名和绑定预检。

自动发布要求 `DB_DIR=/data`、`CONFIG_ROOT=/config`，两个目录分别挂载可写命名卷或宿主目录。CI 将 Compose 解析后的真实卷名或绑定路径与当前容器逐项比较，发现差异时在拉取镜像前退出。迁移后请先把新卷以 `external: true` 和实际 `name` 写入发布运行器使用的 Compose 覆盖配置，并确认运行器能读取管理令牌。出现 `Storage mismatch` 时保留现有容器，核对挂载与迁移记录，避免删除容器后重试。

发布前把独立的 `X_TINKER_ADMIN_TOKEN` 注入 x-tinker 服务的环境，并通过现有密钥管理渠道交付给管理员。CI 从部署目录的 Compose 渲染结果检查服务是否收到令牌，无法读取配置或令牌为空时在拉取镜像前停止。部署后检查容器内 `/health` 和 `/trpc/session`。会话接口匿名请求必须返回 401，带有效令牌的请求必须返回 200 且 `authenticated` 为真。鉴权失败会使部署作业失败，切换后的回滚仍需运维执行。使用 `scripts/test-deploy-auth.sh <本地候选镜像>` 可以在隔离容器复测这些检查。

同一主机上的发布作业串行执行。CI 将本次构建输出的多架构摘要追加到 `IMAGE_TAG`，Compose 中的 `image` 应保留 `ghcr.io/xartifact/x-tinker:${IMAGE_TAG:-latest}` 形式。覆盖文件也必须使用该变量。渲染结果不匹配时会在拉取前退出。部署时仅用已拉取的镜像启动服务，并将容器实际镜像 ID 与本机解析出的候选 ID 比较。

切换到不同镜像前，CI 为旧镜像保留本地标签，在日志中输出 `Previous image retained locally as IMAGE_TAG=rollback-…`。这只保留程序镜像。回滚前先暂停投递，核查数据兼容性和备份。在部署目录把日志中的完整标签填入 `IMAGE_TAG=rollback-<旧镜像完整ID> docker-compose up -d --no-build --pull never x-tinker`。核对镜像 ID、服务健康、管理鉴权和绑定，检查通过后再恢复投递。CI 不清理主机镜像，维护者可在回滚窗口结束后按需移除对应标签。

使用 `scripts/test-deploy-auth.sh <本地候选镜像> <本地旧镜像>` 可在临时 Compose 项目中离线执行切换和回滚。两个镜像须不同且均保留本地标签。脚本跳过远程拉取，使用独立容器、随机仓库名和测试令牌，不使用共享部署目录。

若两个服务分属不同的 Compose 网络，发送端容器内的回环地址指向自身。请先从发送端所在网络验证接收服务的 HTTPS 域名及路由，确保代理允许访问 `/api/xcart/tasks` 且不重定向。不要为此将管理端口直接暴露在公网。隔离演练使用临时共用网络，不能替代实际代理路径验收。

### 在临时数据库演练两个服务的镜像切换

准备本机的旧版和候选镜像、`postgres:18-alpine`、Docker、Python 3 和 Bun。将下列四个变量分别设为本机镜像引用。用 `docker inspect --format '{{.Image}}' 容器名` 可以取得运行中的镜像 ID。

```sh
python3 scripts/test-xcart-upgrade.py \
  --old-cart "$OLD_CART" --old-tinker "$OLD_TINKER" \
  --cart "$CANDIDATE_CART" --tinker "$CANDIDATE_TINKER"
```

脚本先解析并打印镜像 ID，创建临时 Docker 网络、随机回环端口、临时 PostgreSQL 和接收端数据卷。旧版写入测试项目和任务后，脚本切换接收端，执行只读预检，再切换发送端。它通过真实 HTTP API 验证范围外任务不投递、范围内任务进入待审、认领后工作项被取代。随后切回旧版核对项目和任务，再次升级核对绑定、工作项 ID 与认领状态。测试结束清理本次创建的容器、卷和网络，保留镜像。

演练使用合成数据。共享环境切换前仍需备份实际数据库和项目配置，确认迁移窗口、允许外发的产品及接收项目，并记录旧镜像 ID。

### 接收端冷备份与新卷恢复

适用于 `DB_DIR=/data`、`CONFIG_ROOT=/config` 且两个目录使用独立 Docker 命名卷的部署。备份只覆盖 x-tinker 的 PGlite 数据和配置。发送端 PostgreSQL、外部密钥、证书、Worker 工作目录需要分别保管。先暂停投递和派发，核对运行中的任务，停止所有使用源卷的容器，保持停机直到备份成功。脚本会检查占用情况，无法阻止其他运维进程在备份期间启动服务。

使用 `docker inspect --format '{{range .Mounts}}{{println .Destination .Name}}{{end}}' x-tinker` 核对源卷名。将 `SNAPSHOT` 指向受保护存储中的新目录，将 `TINKER_IMAGE` 设为本机含 GNU tar 的可信接收端镜像。恢复镜像还需包含当前的数据库初始化模块、Worker 撤销接口及 `resetPendingAfterRestore` 函数，脚本会在断网容器中打开新数据卷并运行该镜像的数据库迁移。

```sh
python3 scripts/receiver_snapshot.py backup "$SNAPSHOT" --image "$TINKER_IMAGE" \
  --data "$SOURCE_DATA" --config "$SOURCE_CONFIG"
python3 scripts/receiver_snapshot.py restore "$SNAPSHOT" --image "$TINKER_IMAGE" \
  --data "$NEW_DATA" --config "$NEW_CONFIG"
```

备份含敏感数据，归档本身未加密。请使用加密存储，仅恢复来源可信的备份。两个归档写完后生成 `manifest.json`，SHA-256 校验用于发现损坏，无法证明来源。恢复只接受两个尚不存在的新卷名。恢复过程中断时保留已创建的卷，核查后换新名称重试。

**新卷中的待派发 CI 和 Issue 请求需要重新审批。** 快照生成后，原服务可能已经执行过这些请求。离线恢复会将启动时原本会自动派发的工作项退回待审，清除放行规则，并在操作历史中记录原因。人工批准但没有排入自动派发队列的工作项保留原状态。普通服务重启仍会恢复待派发任务。

同一仓库、工作流、分支和提交的 CI 失败重新投递时，恢复后的审批要求仍然有效。即使中途有一次成功，之后再次失败仍需人工批准。确认远端没有重复修复后，在工作项页查看最新 CI 运行并批准。其他提交继续按项目的 CI 策略处理。

**新卷中的 Git 凭据会暂停使用。** 恢复时使用支持 `suspended` 分区的新版镜像。待复核条目保存在同一凭据文件的独立列表中。对于此前仅设置暂停标记的恢复卷，先在新版中打开凭据管理页并确认加载成功，以完成迁移。旧版看不到分区中的条目，不能用于复核。管理员在「系统设置 → 凭据管理」逐项核对备份以后的授权变更，撤销不需要的条目，或在「管理」中确认并保存。此流程仅影响通过恢复脚本生成的副本。直接挂载旧卷不会触发暂停。

可运行 `scripts/test-credential-rollback.sh <新版镜像> <支持凭据但不识别暂停标记的旧版镜像>`。脚本在断网的临时容器中确认旧版无法列出或使用待复核凭据，并验证旧版保存其他条目后新版仍能读取暂停记录。此检查仅覆盖凭据文件兼容性，数据库和其他配置仍需单独验证。

**恢复会使新卷中的所有旧 Worker 身份和未使用的配对码失效。** 原卷和备份保持不变。旧节点尚未领取的尝试标记为 `worker_revoked`，已领取的尝试保留原阶段和历史，供人工核查。恢复命令未成功结束时，禁止将部分恢复的卷接入服务。

用隔离的接收端挂载新卷。核对项目绑定、工作项和管理鉴权，用签名预检验证接收入口。核对旧进程、工作区和远端发布结果，确认没有待核实的推送后再结束悬挂尝试。保留旧 Worker 目录，使用新目录重新配对可信节点，更新项目的执行节点。核对备份时间点之后的其他凭据变更以及自动派发规则，验证通过后再切换正式挂载和投递。

### 两个 Docker 网络间的可选 HTTPS 入口

同一 Docker 主机上的两个服务可以使用 [专用 Nginx 配置](../deploy/xcart/compose.yml)。它只在容器网络监听 8443，没有宿主机端口映射。发送端通过 `https://xtinker-webhook:8443/api/xcart/tasks` 投递。代理仅接受这个路径的 POST，向接收端网络的 `http://x-tinker:3200/api/xcart/tasks` 转发原始请求体和签名。后半段在接收端 Docker 网络内使用 HTTP。要求接收端的网络别名为 `x-tinker`，两个网络均已存在。

1. 在仓库外准备专用目录，放入包含 `DNS:xtinker-webhook` 的服务器证书链 `fullchain.pem` 和私钥 `privkey.pem`。私钥仅挂载给代理。将签发 CA 的公有证书单独只读挂载给发送端，在发送进程启动前设置 `NODE_EXTRA_CA_CERTS` 指向容器内的 CA 文件。
2. 将 `XT_WEBHOOK_TLS_DIR` 设置为证书目录的绝对路径，`XT_SENDER_NETWORK` 和 `XT_RECEIVER_NETWORK` 分别设为发送端和接收端 Docker 网络名。运行 `docker compose -p xtinker-webhook -f deploy/xcart/compose.yml config -q` 验证配置，再用同一命令将 `config -q` 改成 `up -d`。
3. 从发送端网络使用候选环境执行专用网关预检，在绑定列表前加上 `--gateway`。确认唯一绑定和签名后才启用发送 URL。轮换 TLS 文件后重新加载 Nginx 并复测。停用时先清空发送 URL，再用同一 Compose 项目执行 `down`，两个外部网络会保留。

以下示例只适用于已批准对应绑定的专用网关。使用上文的发送端环境变量和受信任的 CA。

```sh
bun --no-env-file scripts/check-xcart-webhook.ts --gateway WS-000:PROD-004=x-tinker
```

脚本先用不带凭据的请求验证管理接口、Worker 接口、健康检查及附加查询参数均返回 404，任务路径的 GET 返回 405，未签名 POST 返回 401。任何一项不符或发生重定向都会在签名探测前退出。全部通过后再验证签名和绑定。直连服务时省略 `--gateway`。这些检查仅覆盖列出的路由，正式发布仍需核对代理配置和实际任务投递。

在镜像切换演练命令中增加 `--https` 可复测该拓扑。需安装 OpenSSL，先用 `docker pull` 拉取 Compose 中固定摘要的 Nginx 镜像。演练使用临时证书和独立网络，验证管理、Worker、健康检查、错误方法及附加查询参数被拒绝，并在回滚和二次升级后重做签名预检。

### App Connect 修复权限预检

管理员在 x-tinker 服务端设置 `X_TINKER_CONNECT_TARGETS`。其值为 JSON 数组，每个项目在所属空间内只能匹配一个目标。例如

```json
[{"projectId":"demo","namespaceId":"default","remote":"https://github.com/team/demo","origin":"https://arbiter.example","provider":"node-a","instance":"tinker-a","resource":"repo_demo","harness":"codex","publish":false,"tokenEnv":"X_TINKER_CONNECT_TOKEN_DEMO"}]
```

`remote` 与项目保存的仓库地址须完全一致。节点须预先登记相同的资源、调用方实例和执行工具。将专属令牌配置在 `X_TINKER_CONNECT_TOKEN_DEMO` 或使用 `X_TINKER_CONNECT_TOKEN_DEMO_FILE` 指向挂载文件。节点身份和 HTTPS 地址由管理员指定，发现请求不携带令牌。权限至少包含 `repository.repair.invoke` 与 `invocations.read`，预检发布还需要 `repository.repair.publish`。

打开「项目 → 可选集成 → App Connect」，点击「连接并检查」。保存的是连接 ID、仓库资源、节点和协商版本。此操作不会切换执行端。换仓、迁移空间或删除项目前先断开连接。停用前保留原目标和令牌，便于撤销远端授权。

运行 `bash scripts/test-app-connect.sh ../x-arbiter ../x-connect` 可在进程内验证三个仓库的契约。依赖 Bun、支持 node:sqlite 的 Node.js 和各仓库已安装的依赖。

### App Connect 执行与停用

预检通过后，只有配置了 `publish: true` 并通过发布权限检查的项目可在「修复策略 → 执行环境」显式选择 App Connect。新项目仍默认关闭派发，首选独立 Worker。原生调用使用 `repository.repair` 1.0。仓库 ID、工具和发布授权来自服务器配置，工作目录、执行程序和验证命令由节点本地策略指定。x-tinker 不会把仓库凭据交给节点。

- 在节点上用 `ARBITER_REPAIR_CONNECT_FILE` 指定策略文件。`arbiterd start` 只受理调用。若调用停在 `accepted`，检查 `rollout.consume` 是否为 `true`，以及是否另行启动了 `arbiterd repair-consume --state "$ARBITER_STATE_DIR"`。加 `--once` 可只运行一轮。单次人工执行可用 `arbiterd repair-local --state "$ARBITER_STATE_DIR" --invocation "$INVOCATION_ID"`。
- 两种执行命令均默认关闭发布。真实发布还需配置节点的 `rollout.publication.enabled`、目标仓库和独立发布令牌，并显式追加 `--publish`。最小配置和失联核对步骤见 x-arbiter 的 `docs/REPAIR_NODE.md`。
- CI 与运行时工作项需要有效的源提交。普通 GitHub Issue 需要唯一且已经核对仓库的读取凭据。系统将默认分支 SHA 固定到本次尝试，并在复核时检查变化。PR 审查跟进仍由 Worker 执行。
- 服务端设置独立的 `X_TINKER_CONNECT_APPROVAL_TOKEN_FILE` 或 `X_TINKER_CONNECT_APPROVAL_TOKEN`。在节点策略中将 `approvalOrigin` 指向 x-tinker 的 HTTPS 地址，`approvalTokenFile` 指向同一专用令牌的私有文件。不要复用管理、派发、连接或发布令牌。
- 节点在准备、执行、推送和建草稿前调用 `POST /api/dispatch/approval`。服务端检查审批、提交、连接、空间和授权。推送时固定 `x-tinker/fix/<工作项 ID>` 与输出提交，之后创建草稿和结算都须匹配。审批服务不可达时暂停。
- 响应丢失后，在「工作 → 工作项详情」核对尝试和调用标识。未确认受理时只按尝试查询。已确认时按调用查询。不会自动重发、切换节点或改由 Worker 补跑。「查看协作标识」会重新检查授权，节点需要另授 `invocations.references.read`。结果仅展示标识。
- 平滑停用时先将节点的 `rollout.mode` 设为 `drain`，保留原绑定、令牌和审批端点。等待在途任务结束后关闭项目派发，再断开连接。紧急停止可以先关闭项目派发，之后的复核会被拒绝，仍可用原连接查询已有结果。直接撤销连接会同时停止查询，须到原节点核对遗留任务。
- 本地验收脚本还需要 Linux、Git 和可用的 `/usr/bin/bwrap`。脚本只推送到临时裸仓，使用测试 Agent 和模拟草稿 API。真实 GitHub 发布与关闭的验收仍由 TASK-3166 和 TASK-3672 跟踪。
