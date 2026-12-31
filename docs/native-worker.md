# 独立 Worker 运行手册

Server 管理审批、节点和运行状态。Worker 主动通过 HTTPS 领取任务，在自己的 Linux 主机上准备代码、运行 Agent、验证并交付草稿。可以只把 Server 部署在 Docker 中。无需挂载 Docker Socket，也无需配置 x-arbiter。

## 1. 配对节点

在 Worker 主机准备 Bun 1.3+、Git、util-linux 的 `flock`、Bubblewrap (`bwrap`)、Codex CLI 和已经登录的独立运行账号。GitHub 发布还需安装并授权 `gh`，确保该账号对目标仓库具有 Git 推送权限。只向可信维护者开放管理端。

在仓库根目录运行以下命令。已安装 CLI 时可将 `bun packages/cli/src/index.ts` 换成 `x-tinker`。

```bash
export X_TINKER_WORKER_DIR="$HOME/.x-tinker/worker-data"
bun packages/cli/src/index.ts worker probe
```

在「系统设置 → Worker 管理」输入节点名称，生成十分钟内有效的一次性配对码。关闭窗口只隐藏配对码。重新进入管理页仍可查看待配对节点、ID 和到期时间，无法再次查看码值。如不再使用，请点「作废配对码」。若 Worker 已抢先完成注册，作废操作不会影响已注册节点，请核对节点 ID 后决定是否撤销授权。

管理端也可使用已配置管理令牌的 CLI。运行 `x-tinker worker pair devbox` 会在标准输出返回包含一次性配对码的 JSON，请勿写入日志。下列管理命令按需使用。

| 命令 | 用途 |
| --- | --- |
| `x-tinker worker pending` | 查看未过期的待配对记录，不含码值 |
| `x-tinker worker discard <配对ID> --confirm` | 作废未使用的配对码 |
| `x-tinker worker list` | 查看已注册节点 |
| `x-tinker worker list --project demo --namespace default` | 按空间检查项目与节点上各 Agent 的本机授权是否匹配 |
| `x-tinker worker revoke <节点ID> --confirm` | 撤销已注册节点，运行中的任务仍需人工核查 |

在项目的“执行环境”中选择“管理 Worker”，或在系统设置展开“Worker 管理”。输入节点名称并生成一次性配对码。在 Worker 主机运行 `x-tinker worker register https://你的服务域名`，按提示粘贴配对码并回车。终端不回显输入，按 Ctrl+C 取消。管理页面确认配对后，在同一目录配置下运行 `x-tinker worker start`，回到项目选择 Worker 和已验证的 Agent。局域网浏览器无法写入剪贴板时，点击“复制配对码”会显示并选中配对码，复制后可点击“隐藏”。

脚本仍可从标准输入读取配对码，避免把实际密钥写进命令历史。

```bash
read -rs -p '配对码 ' pairing_code
printf '%s' "$pairing_code" | bun packages/cli/src/index.ts worker register http://127.0.0.1:3200
unset pairing_code
```

本机可使用容器映射的回环 HTTP 端口。跨主机使用 HTTPS。直接在局域网地址监听的 Server 可以设置 `X_TINKER_LOOPBACK=1`，另外监听同端口的 127.0.0.1。Worker 将身份写到工作目录的 `identity.json`，仅持有该节点的凭据。Server 保留摘要。节点撤销后请保留旧目录，核查未发布成果，并用新的 `X_TINKER_WORKER_DIR` 配对。注册与启动、清理共用目录锁。目录中已有身份或留有 `claim.json`、`publication.json`、`result.json` 时，注册会在发送配对码前退出。请勿将旧节点的恢复文件复制到新目录。

### 从接收端备份恢复后

通过 [接收端冷备份与新卷恢复](README.md#接收端冷备份与新卷恢复) 恢复服务时，旧 Worker 身份和配对码在新卷内统一失效。旧节点收到 401 时先确认服务是否发生恢复，保留原工作区和回执，核对远端后再重新配对和绑定。不要复制旧身份文件或把旧回执移到新节点。

### 回执异常排查

Worker 会核对配对身份、心跳、领取和进度回复。即使 HTTP 状态为 200，空对象、字段类型错误或矛盾的领取状态也会中止本次操作。遇到 `Invalid Worker pairing response` 时不会写入新身份。请在管理端核对是否已完成注册，若已注册但本机没有有效身份，先撤销该节点再重新配对。若身份已写入且仅心跳失败，修复服务地址对应的代理或服务后使用原目录启动。

如果领取回复丢失期间原 CI 已重跑通过，节点重放领取请求时会收到 `consumed: true`。该次执行记录显示已取消，工作项保持 `superseded`。后续新失败按项目策略重新处理。

收到异常领取回复后保留原 `claim.json`。访问仓库前，Worker 会校验任务的项目、仓库、分支、提示词和本轮上报的 Agent。普通 Issue 允许使用分支当前版本，CI、运行时修复和 PR 评审必须提供完整提交 SHA。Issue 和评审必须有仓库 ID。自动审批规则与内容摘要、评审地址与评审摘要需要相互匹配。遇到 `Invalid Worker claim response`，请检查服务端版本和节点能力，恢复后使用原目录重启。

推送期间进度通信中断时保留 `publication.json`，下次启动先只读核验。恢复时若进度回复不明确，不会消耗远端核验次数。检查代理是否替换了 API 响应，避免直接删除记录或再次派发。

## 2. 授权项目

新节点不会自动取得本机仓库或发布权限。Worker 管理员在 `$X_TINKER_WORKER_DIR/projects.json` 中按项目 ID 指定授权。以下示例需将验证命令换成项目实际可离线执行的检查。

```json
{
  "demo": {
    "remote": "https://github.com/owner/demo.git",
    "agents": ["codex"],
    "verify": "bun test",
    "publish": false,
    "confirmPublish": true
  }
}
```

### 从控制台追加一个项目

新项目尚未获得节点授权时，进入「项目 → 执行环境」，找到对应 Worker，展开「生成本机授权草稿」。先在项目中保存 HTTPS 或 SSH 仓库地址。选择一个 Agent，检查仓库和验证命令。项目未指定验证命令时，在草稿里填写节点要执行的命令。自托管实例还需选择平台并填写已在节点配置的凭据别名，不要输入令牌。

下载文件后，在运行 Worker 的主机上使用服务账号，确认 `X_TINKER_WORKER_DIR` 指向该节点。在下载目录中运行以下命令，每次下载都会生成新的文件名，修改草稿后请重新下载。请核对浏览器实际保存的文件名，以下以 `demo` 项目的一次下载为例。

```bash
x-tinker worker add-policy worker-demo-7ae42c90.json
```

预览会显示项目、远程地址、Agent、验证命令、凭据别名和目标文件。请核对命令来源，避免在其中写入密钥。预览不执行命令，也不写入配置。仅在 `canAppend` 为 true 且内容符合本机授权范围时追加。已有项目会返回 `canAppend: false`，`differences` 列出仓库地址、平台、凭据别名、验证命令、Agent 准入和发布设置中有差异的字段。空列表只说明这些检查通过，节点额外允许的 Agent 和本地覆盖项不参与对比。

```bash
x-tinker worker add-policy worker-demo-7ae42c90.json --apply
x-tinker worker check-policy demo
```

导入只接受不超过 64 KiB 的普通 JSON 文件，包含一个项目和一个 Agent，必须显式设置 `publish: false`。已有项目不会被覆盖。修改已有授权或配置发布、子模块、缓存和 Git 用户时，请直接维护节点上的 `projects.json`。导入后等待下一次心跳，再到项目中选择执行端。追加授权本身不会派发任务。

### 核对节点授权

若节点在线却没有可选 Agent，在 Worker 服务账号下用与服务相同的 `PATH` 和 `X_TINKER_WORKER_DIR` 执行 `x-tinker worker probe`。检查 `command -v codex` 指向的程序。依赖宿主机主目录或交互式终端的启动脚本在沙箱中可能无法工作。将实际可执行文件所在目录放到服务的 `PATH` 前面，再用 `x-tinker worker verify-agent codex` 验证。该命令会使用已登录账号在临时目录中运行一次真实任务。修改服务环境后，在没有运行中任务时重启 Worker。

如果在配对后才写入 `projects.json`，等待常驻 Worker 的下一次心跳，再刷新执行环境并保存绑定。仅运行 `probe` 或 `check-policy` 不会更新服务端。单次模式下 `worker start --once` 还会尝试领取任务，只在准备好执行时使用。

「项目 → 执行环境」在每个 Agent 下显示最近一次心跳的授权结果。节点在线仅说明它能联系服务端。项目与 Worker 的仓库地址需要完全相同，包括末尾的 `.git`。项目未填验证命令时采用节点配置。指定命令时两端须一致。匹配结果不包含远端仓库权限或发布权限。

| 状态 | 含义和操作 |
| --- | --- |
| `matched` | 当前项目 ID、仓库地址、Agent 和验证命令符合本机策略。 |
| `mismatch` | 没有匹配的授权。在 Worker 主机执行 `x-tinker worker check-policy demo` 核对。 |
| `invalid` | 未找到匹配项，且策略文件不可读、格式有误或含无效条目。修复后等待下一次心跳。 |
| `unknown` | 旧版节点或上报超过容量。沿用执行前的本地校验。 |

节点通常每 20 秒更新一次。离线节点显示最后一次快照。已知不匹配或策略无效时，控制台禁用对应选择，服务端在派发和首次领取时再次检查。Worker 仍在本地执行最终授权检查。修复授权后等待心跳更新，在工作队列中重新核对并派发。

心跳携带与节点身份关联的匹配摘要，不发送本机策略文件、路径、令牌或命令正文。为兼容旧版 8 KiB 请求限制，每次最多 160 条摘要，每个项目与可用 Agent 的组合占两条。超过限制时整批省略，避免用不完整的清单拒绝授权。

保存后，在 Worker 主机离线检查指定项目。无需配对或停止运行中的 Worker。

```bash
bun packages/cli/src/index.ts worker check-policy demo
```

命令只检查所选项目的配置格式、平台和仓库地址是否匹配，输出平台、Agent 列表、发布模式、LFS 开关和子模块数量。它不会连接 Server、读取令牌、执行验证命令或检查远端权限。检查失败时退出码为 1，错误信息不回显配置值。

- `publication` 为 `disabled` 表示尚未允许发布，`confirmation` 表示每次都要确认，`automatic` 表示任务获批且通过验证后可以直接发布。
- 升级前检查已有配置。只支持 `remote`、`verify`、`agents`、`publish`、`confirmPublish`、`provider`、`credential`、`gitUser`、`cacheFrom`、`submodules`、`lfs`。请移除额外字段和拼错的字段。三个开关使用 JSON 布尔值，不能写成字符串。Agent 列表必须是非空数组。子模块需映射到同一主机上的仓库。领取后、下载代码前、读取子模块或 LFS 前、启动 Agent 和执行验证命令前、发布前都会复核当前项目策略。移除项目或所选 Agent，变更仓库、凭据引用、验证命令、缓存来源、子模块映射或 LFS 开关，都会在下一次检查时停止尝试并记录 `configuration`。已有工作区保留。修改文件不会立即中断已启动的进程，需要立即停止时请同时终止任务并核实节点进程。
- 仓库地址必须与项目配置完全一致，包括末尾的斜杠。Worker 支持 HTTPS 和 SSH（含 `git@host:owner/repo.git`），Server 在派发前拦截 HTTP 和无效仓库路径。解析平台 API 路径时会去掉末尾的单个斜杠和 `.git`，Git origin 和节点策略仍按原地址校验。若项目填写了验证命令，也必须与节点策略一致。任务描述和 Webhook 内容不能指定可执行工具、凭据路径或验证命令。
- 对带平台仓库 ID 的工作项，Worker 会在拉取、推送、创建草稿和只读恢复前向平台核对 ID 与完整仓库路径。GitHub 通过节点的 `gh` 查询，GitLab 和 Gitea 使用节点配置的 API 凭据，需要仓库元数据读取权限。出现 `repository_unverified` 时先检查平台权限、仓库是否改名或重建、项目与 Webhook 绑定是否一致。若推送已开始，还要检查远端分支及草稿状态。升级时同时更新 Server 和 Worker，旧任务或旧恢复记录缺少 ID 时仍使用原有地址校验。
- 默认通过节点账号的 Git 身份拉取代码。可配置 `cacheFrom` 指向 origin 一致的可信本地仓库。首次建立缓存时，普通仓库只复用目标分支的 `refs/remotes/origin/<分支>`，裸仓库使用对应的 `refs/heads/<分支>`。找不到对应引用时直接从远端拉取。Worker 不复制开发者工作区、其他本地分支或标签，每次仍从远端更新并核对基线。私有 CA 可通过 `GIT_SSL_CAINFO` 和 `NODE_EXTRA_CA_CERTS` 提供。
- 自托管实例增加 `provider`（`gitea` 或 `gitlab`）与 `credential`（如 `TEAM`）。在 Worker 进程配置 `X_TINKER_GIT_TEAM_HOST` 及 `X_TINKER_GIT_TEAM_FILE` 或 `X_TINKER_GIT_TEAM_TOKEN`。使用 HTTPS Git Basic 认证时可加 `gitUser`。Server 托管的令牌不下发。SSH 可使用节点自己的 SSH Agent 和受信主机配置。
- 子模块需在 `submodules` 逐项指定路径到同主机完整 Git URL 的映射，仅支持一级模块。启用 `lfs: true` 前需安装 Git LFS。自定义仓库 LFS 端点会被拒绝。
- Worker 在验证前记录候选 Git 树，验证结束和等待发布确认结束时都会检查待提交文件。若验证命令改写、删除待提交文件或改变可执行权限，任务会以 `verify_changed` 停止并保留工作区。请让 Agent 在验证前完成格式化和代码生成，验证命令只检查结果。若 Agent 删除或改名的源文件在验证或等待确认时被重建，即使原路径已加入 `.gitignore`，也会停止发布。验证阶段新增的独立未跟踪报告不会随候选提交发布。升级时先更新 Server，再更新 Worker。
- 原 CI 在 Worker 发布途中重跑通过时，等待 Worker 确认实际交付。若发布失败或管理员确认已停止，工作项转为 `superseded`，执行历史保留失败原因。若成功，继续跟踪交付的 PR。
- 对人工批准的任务，Server 在 Worker 上报准备、编辑、验证、等待确认和进入发布时复核执行模式、节点、Agent、仓库地址和验证命令。发现绑定变化会取消这次尝试，恢复配置也不会让已取消的任务继续。请核对配置后重试。已经进入发布阶段的任务可能已写入远端，仍允许回报实际结果。
- `publish` 未开启时验证通过后等待。核对工作区和发布身份，将本机策略改为 `publish: true` 后再点工作项的「继续发布」。仅在 `publish: true` 且 `confirmPublish` 未开启时直接发布。GitHub 创建 draft PR，Gitea 使用 WIP 标题，GitLab 使用 Draft 标题。合并仍由仓库维护者决定。

### 从管理端选择执行节点

在管理端设置 `X_TINKER_URL` 和 `X_TINKER_ADMIN_TOKEN`。节点完成配对并上报能力后，使用列表中的节点 ID 和该节点支持的 Agent。无需把管理令牌交给 Worker 进程。

```bash
x-tinker worker list
x-tinker project update demo --execution worker --worker-id "$WORKER_ID" --agent codex
```

列表中的 `seen` 表示最后联系时间，`pauseReason` 表示暂停原因。保存前 CLI 会核对节点与 Agent，实际领取仍取决于节点在线状态和本机策略。新项目默认关闭派发。可用 `x-tinker project update demo --execution off` 关闭派发。可选的 x-arbiter 支持 `--execution shared` 使用全局环境和 `--execution custom` 使用项目环境。

## 3. 执行与排障

```bash
bun packages/cli/src/index.ts worker start
```

也可以使用 `worker start --once` 轮询一次。单个节点同一时间处理一项任务。切到「项目 → 修复策略 → 执行环境」选择节点和 Agent。系统设置里的「接收实例」展示 Webhook 所属实例、仓库绑定和最近一次投递。

在「项目 → 仓库地址」核对实例、仓库 ID 和投递 ID，也可以运行 `x-tinker connection list --project <项目 ID>`。若项目已设置远端，投递中的仓库路径和配置的实例必须匹配该远端，否则返回 403。升级前缺少绑定信息的回执及与当前绑定不符的回执均不显示为已验证。请从当前仓库发送新的测试投递或受支持的事件，使用新的投递 ID。

在已经登录 GitHub CLI 且能读取仓库 Webhook 的机器上运行 `x-tinker connection check-github xartifact/x-tinker --url http://127.0.0.1:3201`。使用该实例的管理员令牌，可加 `--project <项目 ID>` 限定项目。命令只发起读取请求，无需把 GitHub 凭据交给 Server。

- `bindings` 只统计能提供实例来源和投递 ID 字段的 GitHub 绑定。`bindings` 为 0 时先查看 `legacyBindings`。若两者都为空，请核对实例、项目和仓库 ID。
- `legacyBindings` 列出旧接口中同仓库 ID 的候选连接。`endpointMatches` 表示回调地址是否与该仓库的 Hook 一致，`missing` 列出缺少的字段。仅地址相同无法确认投递归属。请升级对应接收端并产生新的测试事件。旧连接不计入 `verified` 或 `publicEndpoints`。新版绑定的 `publicEndpoints` 为 0 时请检查 `X_TINKER_WEBHOOK_PUBLIC_URL`。
- `missingEvents` 列出缺少的事件。`receivers` 仅列出回调地址完全匹配的接收端。输出省略回调地址和投递标识。
- `hooks[].deliverySummary` 仅查询回调地址匹配的 Hook，包含旧版候选连接。统计最近 100 条中属于此仓库、时间有效且不早于 Hook 更新的 Issue、Push、PR、审查和 Actions 投递。值为 `null` 表示无法统计，某事件的 `total` 为 0 表示当前窗口内没有该类投递。
- 按 x-tinker 响应约定，`accepted` 对应 202，`duplicate` 对应 200，`ignored` 对应 204。`failed` 统计非 2xx 响应，`noResponse` 表示没有响应码，其他成功响应归入 `other2xx`。`redeliveries` 是其中被 GitHub 标记为重投的次数，已包含在总数中。验收时还要核对相应的工作项和提交。
- `connection list` 和 `check-github` 的 `receivers` 显示 `secretAvailable`。当前密钥无法读取或文件格式无效时为 `false`，该接收端不会通过核验。旧版服务没有提供状态时，`check-github` 显示 `null`，沿用原有回执检查。
- 挂载密钥文件后，服务端按仓库记录成功投递时的文件版本。文件被改写或替换后，`secretChanged` 为 `true`，历史投递 ID 和时间仍保留，接收端等待新投递。请为每个绑定仓库发起一次新的签名事件或签名 ping。普通事件重复投递不会刷新回执。
- 文件版本由设备号、inode、修改时间与状态变更时间组成，数据库不保存 Webhook 密钥或其内容摘要。即使内容不变，重新挂载、修改文件权限或升级后首次读取旧版文件回执也可能要求新投递。直接通过环境变量传入的密钥没有文件版本，替换后请主动验证。
- `verified` 为 true 表示至少一个启用 JSON 的活跃 Hook 订阅完整，项目远端一致，且当前接收端的投递 ID 和事件类型与同仓库最新相关成功投递一致。GitHub 投递时间与接收端回执时间都不能早于 Hook 更新。检查范围为每个匹配 Hook 的最近 100 条投递。忽略未产生回执的 204 响应，验证用的 ping 除外。
- `receipt` 为 `before_update` 表示 GitHub 投递或接收端回执早于 Hook 配置更新。请生成带新投递 ID 的测试事件。重投旧事件会沿用 ID，接收端去重后不会刷新原事件的回执时间。`delivery_failed` 表示最新相关投递未返回成功状态，请检查 GitHub 投递详情。`not_received` 表示接收端没有回执。`not_confirmed` 表示回执不匹配、缺少有效时间或没有可核对的投递。自动化应检查 `verified` 值。即使核验通过，仍需分别验收 PR、审查和 CI 的工作项联动。

1. 默认人工审批。GitHub Issue 的自动批准需要显式配置数字用户 ID 和标签，仅适用于首次 opened 且作者与触发者均匹配的事件。规则还会核对仓库与 Worker 绑定。CI 自动审批独立配置。
2. 批准后，工作项展示执行节点、基线、阶段记录和最近心跳。只记录受限的阶段与错误类型，不传回终端原文。GitHub 的 changes_requested 审查事件可以产生独立待审批工作项。重开 PR 后，系统按审查提交时间和最近有效的重开时间区分新旧意见。时间相同或缺失时按接收顺序判断。若新审查先于重开通知或 Worker 的成功回报到达，系统会在收到通知或回报时核对分支与提交，补建待审批工作项。Worker 在启动 Agent 前和追加提交前都通过本机 `gh` 核对 PR 状态、同仓库分支、提交、审查 ID、状态和正文摘要。无法核实时以 `review_unverified` 停止。若是临时访问故障，恢复后可重试。若审查已撤销或改写，请核对最新意见。已经推送的提交仍可只读核对并补报。升级时先更新 Server，再更新 Worker。
3. Agent 在 Bubblewrap 中运行，需要连接其模型服务。它可以访问自身的模型认证文件和网络。测试步骤默认断网，只提供工作区及只读工具。安装依赖、私有服务和模型访问需要事先准备。不要向不可信用户开放无人值守执行。Git、发布和 Worker 身份不挂入沙箱。
4. 节点通过 `X_TINKER_JOB_TIMEOUT_MS` 设置最长运行时间，默认 30 分钟，含等待发布时间。使用 1 至 2147483647 的十进制整数，单位为毫秒。终止操作由下一次进度请求接收。断线后不会自动重复派发。管理员确认旧进程已经停止并核对远端后，可用「核查后结束」解除悬挂。结果未获确认时保存在节点的 `result.json`，重连后优先补报。首次上报和补报都要求 Server 返回布尔值 `settled: true`。缺少确认时，`worker start --once` 以非零状态退出，常驻进程会继续补报。请保留原目录中的结果文件。如果成功补报的执行已经失败，或提交 SHA、PR/MR 地址与该次执行的回执不符，Server 会返回 HTTP 409。旧库升级只在工作项仍关联原执行且产出 SHA 一致时回填地址，无法核实的历史回执需要人工确认。先停止节点，核对 `result.json` 中的执行 ID、提交、远端草稿与 `work attempts` 历史，确认交付归属并备份未发布成果。确认无需补报后，将冲突记录移出节点目录留档，再启动 Worker。请先升级 Server 以启用冲突检测。
5. 失败工作区保存在 `worktrees/<runId>`。重试使用新目录。首次上报、结果补报和发布恢复共用相同的清理条件。Server 确认发布成功后，Worker 会核对工作区和仓库缓存之间的双向 Git 路径，以及分离的 HEAD 是否仍指向发布提交的唯一父提交。仅在这些检查通过、暂存区和已跟踪文件与发布提交一致、没有额外文件且 Git 允许移除时清理本次工作区。未跟踪文件、被忽略的文件及验证产生的额外报告都会让工作区保留。请按执行 ID 检查保留目录，转存需要的文件后再手动清理。使用支持文件锁的本地持久卷，保留 `worker.guard`。进程退出时内核释放锁，失效的 PID 文件会在启动时更新。遇到无效 PID 或已被其他进程占用的 PID 时，请先核查旧进程，再处理 `worker.lock`。离线清理缓存可先运行 `worker prune 30` 预览，核对后运行 `worker prune 30 --apply`。带有工作区的缓存不参与回收。`X_TINKER_MIN_FREE_BYTES` 默认 268435456 字节（256 MiB），接受 0 至 9007199254740991 的十进制整数。0 关闭最低可用空间限制。请勿添加单位或小数点。

   运行 `worker probe` 可查看 `timeoutMs`、`minFreeBytes`、`freeBytes` 和 `storageReady`。容量不足时，节点仍处理已有结果，向 Server 上报空 Agent 列表，暂停领取新任务。常驻进程每四秒复查，容量恢复后重新上报能力。单次模式在没有结果需要补报时以非零状态退出。时限或容量配置格式错误时，修正环境变量后重新启动 Worker。阈值只检查当前可用空间，不会预留容量。请在磁盘写满前清理缓存，保留足够空间写入锁和恢复记录。


   在「系统设置 → Worker 管理」或项目的「执行环境」中查看节点最近上报的暂停原因。节点恢复后，正常心跳会清除该提示。工作项仍保留上一次派发的失败原因，已批准的工作项可在恢复后重新派发。

   | 心跳中的 `pauseReason` | 操作 |
   | --- | --- |
   | `worker_recovery_pending` | 运行 `x-tinker worker recovery` 检查恢复状态。若持续出现，检查节点日志、恢复文件、服务端回执及远端草稿，保留原文件 |
   | `worker_storage_low` | 在节点释放空间，等待常驻 Worker 重新上报能力 |
   | `worker_invalid_limit` | 用 `worker probe` 检查时限和容量设置，修正后重启 |
   | `worker_storage_unknown` | 检查节点目录和挂载是否可访问，再运行 `worker probe` |

   恢复期间节点继续处理原任务，暂停接收新任务。若同时有容量或资源配置问题，优先显示资源原因。常驻节点确认补报并完成恢复后重新上报可用工具。旧版服务拒绝新原因时，节点改用空工具列表暂停领取，继续补报。

   只上报原因代码，容量数值和路径保留在节点。旧版 Worker 未提供原因时，空列表仍显示为未检测到 Agent。

6. 已在隔离工作区实测 Codex、Pi、OMP 和 Grok 的非交互编辑。Grok 仅额外允许 Edit 和 Write。使用 Pi、OMP 或 Grok 前，按下方步骤在 Worker 账号下验证。

### 缓存初始化与重试

首次拉取在节点 `repos/.initializing-*` 临时目录内完成，成功后才重命名为正式缓存。普通错误会清理本次临时目录。进程被强制终止时可能留下临时目录，下一次尝试使用新目录。停机并确认旧 Git 进程已退出后，可用 `x-tinker worker prune 7` 预览超过七天的正式缓存及遗留临时缓存。核对清单后再用 `x-tinker worker prune 7 --apply` 清理。临时缓存需要匹配创建时写入的目录标记，目录、标记和已有的 `FETCH_HEAD` 都要超过保留期，并通过裸仓库和工作区检查。没有标记的旧目录仍需人工核查。已有缓存的 origin 不匹配时仍会停止，不会覆盖旧缓存。请使用独立的 `repos` 和 `worktrees` 目录，Worker 拒绝这两个目录和单仓库缓存目录上的符号链接。

### 查看保留的工作区

在 Worker 主机上使用与节点相同的 `X_TINKER_WORKER_DIR`。查看清单无需管理令牌或节点身份，可在运行期间执行。

在控制台「项目 → 源码与验证」可以选中该项目的定位命令。请在实际运行 Worker 的主机上，使用和服务相同的账户及 `X_TINKER_WORKER_DIR` 执行。默认根目录为 `~/.x-tinker/worker-data`。外部执行端路径不控制 Worker 的下载位置。

```bash
x-tinker worker locate demo
```

- `no_policy_file` 表示没有本机授权文件，`not_authorized` 表示文件中没有此项目。先核对输出的 `policyFile` 是否对应正确的节点。
- `authorized` 只说明当前本机项目策略有效。该命令不检查远端权限，也不会下载代码。
- `cachePath` 为当前项目 ID 和仓库地址对应的裸 Git 缓存目录，未找到时为 `null`。请在 `worktrees` 里查找双向链接有效的工作区路径及尝试 ID。缓存存在时工作区也可能为空。
- `brokenLinks` 统计指向该缓存但缺少有效反向链接的工作区。更换地址或移除授权后，旧工作区可能仍在磁盘。使用以下命令检查完整清单，勿根据定位结果删除文件。

```bash
x-tinker worker workspaces
x-tinker worker workspaces 7
```

清单按目录修改时间从早到晚排序。第二条命令只列出目录修改时间至少在七天前的工作区。返回的 `id` 可与管理端 `work attempts` 的尝试 ID 对照。`modifiedAt` 是工作区根目录的修改时间，编辑已有文件的内容可能不会更新它。`linked` 表示工作区与 Git 缓存的双向路径是否匹配。清单可能包含正在运行的任务，不能据此判断哪些成果可以删除。

离线执行 `worker prune` 时，即使 Git 缓存中的反向记录丢失，工作区指向的缓存仍会保留。若无法确定工作区属于哪个缓存、缓存根目录被符号链接替代，或仍有发布或结果回执待处理，清理会停止。请先核查工作区和节点恢复记录，保留尚未发布的文件。

### 核对待审批的 Issue

开启 GitHub Issue 自动批准前，先升级 Server 和所有相关 Worker，确保 Worker 运行账号已登录 `gh` 并可读取目标仓库的 Issue。自动批准任务在启动 Agent 前和首次推送分支前，都会用节点本机的 `gh` 查询对应 Issue，核对地址、开放状态、作者 ID、规则标签、标题和正文。手动批准的任务无需这次额外查询。服务端保存的凭据不会传给节点。

自动批准的 Issue 验证失败后，重试仍受原规则约束。更换节点、切换 Agent、修改或停用规则后再重试，工作项会回到待审批。移除审批规则指定的标签会撤销失败任务的自动授权。若 GitHub 通知明确移除的是其他标签，且规则标签仍在、标题、正文和地址均未改变，任务可继续。通知缺少标签信息时仍需重新审批。即使通知未送达，Worker 也会在重试启动和推送前复核上游。可在执行历史中查看之前的失败原因。

如果读取失败、内容不符或旧队列缺少摘要，本次执行记录为 `issue_unverified`，不会启动 Agent。工作项回到待审批，已收到关闭通知的工作项保持拒绝。请先打开原 Issue 核对当前状态和正文。若内容不同，需要在平台重投最新编辑事件，确认工作项已刷新后再批准。如果任务等待人工确认发布，第二次核对会在确认后执行。服务端也会复核项目的 Worker、Agent、验证命令、仓库及自动审批规则。排队期间规则被撤销时，任务回到待审批。执行期间收到变更通知会在下次进度上报时通知自动任务停止。失败工作区保留。GitHub 查询和 Git 推送是独立操作，最后一次核对后仍可能发生变化，已经完成的推送不会自动撤销。

工作项页面展示待审批 Issue 的正文。标题、正文或地址更改后，尚未派发或已排队但尚未领取的审批失效。旧队列记录标记为取消，重新批准后 Worker 才能领取修改后的内容。同样内容的重复编辑通知不会撤回新审批。已领取的人工批准任务继续使用领取时的内容，必要时可手动终止。

GitHub、GitLab 和 Gitea 的 Issue 通知按实例、仓库和编号分别核对。平台更新时间更早的编辑、关闭或重开只保留事件，不改变工作项。时间相同或缺失时按接收顺序处理。同一次重开换投递 ID 再发时，系统按平台时间、标题、正文、地址和默认分支的摘要识别重复通知，保留人工决定和执行记录。收到关闭通知后会清除该摘要，允许同一秒内再次重开。若缺少时间且关闭通知也未送达，内容完全相同的重开会按重复通知处理。初次打开通知不能重新激活已关闭的 Issue，也不能覆盖已有工作项。关闭后需要明确的重开通知。

当编辑或移除标签先于打开通知到达时，系统从保留的事件中读取较新的内容，仅创建待人工审批的工作项。若正文已被清理，不会用迟到的打开通知启动执行。升级后首次收到相关通知时，系统可从仍保留的事件恢复顺序。之后按 Issue 保留最新事件 ID、时间和关闭标志，不额外保存正文。

独立 Worker 执行失败后，如果 Issue 在执行中或失败后被编辑，工作项回到待审批。关闭的 Issue 进入已拒绝，重开后需要重新批准。执行期间收到这些通知不会启动第二次执行。节点失联时，管理员核查结束也会应用同样的规则。已发布的草稿仍按 PR 或 MR 状态跟踪。原执行 ID 和失败原因保存在历史记录中。

管理页面批准、拒绝、手动派发和重试时会提交当前版本。若提示内容有变化，核对刷新后的工作项再决定。CLI 可先运行 `x-tinker work show <id>` 查看内容和 `decisionVersion`，再用 `x-tinker work approve <id> --if-version <decisionVersion>` 或 `x-tinker work reject <id> --if-version <decisionVersion>`。对已批准但尚未执行的工作项，用 `x-tinker work dispatch <id> --if-version <decisionVersion>` 手动派发。若 Issue 修改后又获批，旧版本无法派发新内容。失败后可用 `x-tinker work retry <id> --if-version <decisionVersion>` 重试。请使用查看失败记录时取得的版本。即使下一次执行也失败，旧版本请求仍会返回冲突，不会新增尝试。兼容旧客户端，省略版本表示对服务端当前内容做决定。

GitLab 推送后可能短暂报告源分支不存在。只有创建 MR 时明确返回 HTTP 400 且唯一校验错误为 `source_branch: ["does not exist"]`，Worker 才会等待并重新检查远端分支 SHA 和已有 MR，最多重试五次。超时、其他错误或分支变动需要人工核查，不自动重复发布。

### 验证本机 Agent

以 Pi 为例，配置应只包含分配给 Worker 的提供方和模型。Pi 读取 models.json，OMP 读取 models.yml，Grok 读取 config.toml。沙箱没有宿主机的模型发现缓存，需要在配置中列出模型。配置文件可能含模型密钥，请使用专用账号和仅该账号可读的文件，避免将其提交到仓库。Agent 进程可以读取挂载的模型配置。

```bash
export X_TINKER_PI_CONFIG="$HOME/.config/x-tinker/models.json"
export X_TINKER_PI_MODEL="provider/model"
bun packages/cli/src/index.ts worker verify-agent pi
export X_TINKER_PI_ENABLED=1
bun packages/cli/src/index.ts worker probe
```

OMP、Grok 分别使用 OMP、GROK 前缀及小写命令参数。指定 CONFIG 后默认不挂载其他认证文件。如另需专用 auth.json，可设置同前缀的 AUTH 绝对路径。验证会向选定模型发送固定的测试请求，可能产生费用。Worker 检查临时文件的实际改动，最多等待两分钟，随后清理临时目录。验证记录保存在 Worker 数据目录，只存工具和配置元数据的摘要。更换二进制、模型或配置文件后需重新验证。运行服务时请沿用相同目录、环境变量和账号。probe 不发模型请求，不能持续判断上游服务是否在线。

## 4. 接入自托管仓库

在 Server 的 `X_TINKER_WEBHOOK_CONNECTIONS` 数组中为每个实例指定独立连接。例如以下配置中的域名、仓库数字 ID 和项目 ID 需要替换。

```json
[
  {"id":"team-gitlab","provider":"gitlab","instanceUrl":"https://gitlab.example.org","secretEnv":"GITLAB_WEBHOOK_SECRET","repositories":[{"repositoryId":"17","projectId":"demo"}]},
  {"id":"team-gitea","provider":"gitea","instanceUrl":"https://git.example.org","secretEnv":"GITEA_WEBHOOK_SECRET","repositories":[{"repositoryId":"17","projectId":"other"}]}
]
```

更换仓库路径、平台或选库 ID 时，管理界面会清除原有 Issue 自动批准规则，并把 CI 自动修复改为人工审批。首次为手填地址选定平台 ID 也会触发此保护。原有手动审批和关闭策略保持不变。仅切换同一仓库的 HTTPS 与 SSH 地址时保留规则，节点策略仍需与新地址一致。整份配置保存采用相同保护。直接调用 `projects.update` 时可以显式提交新仓库的规则，例如 CLI 更新仓库时同时指定 `--ci-fix`。

已有项目可在「仓库地址」中直接选库。仓库按原路径重建后，需重新选择、核对平台仓库 ID 并更新连接。对已有平台仓库 ID 的工作项，PR、审查与 CI 回流会同时核对仓库 ID 和地址。

选库后，Server 在原生任务入队、领取及发布前核对来源平台、实例和仓库 ID。旧工作项缺少 ID 或与已选仓库不一致时，手动审批不会启动执行，已排队的尝试会记录为配置失败，正在等待发布的尝试会取消。更换仓库不会把旧任务迁移到新仓库。已进入发布阶段的任务仍可回报实际结果。

新建运行时修复优先使用已选仓库身份。手填地址的项目在创建修复时核对当前连接、项目和仓库地址。若仅有一个平台仓库 ID 有匹配的已验证投递记录，服务端会把它保存到工作项，并在派发、Worker 领取和发布前复核。多条记录指向不同仓库 ID 时会阻止派发。没有已验证记录时仍可使用独立 Worker，工作项只按项目和仓库地址关联。已有工作项不会自动改绑，复用路径前请先核对未完成的修复。

SDK 的 `repository.owner` 要填写完整命名空间。例如 GitLab 仓库 `company/team/service` 的 `owner` 是 `company/team`，`name` 是 `service`。仅填写 `team` 会被拒绝。

密钥由 Server 环境变量提供，平台端使用相同密钥。回调路径为 `/api/webhooks/<连接 ID>`。实例地址必须与事件中对象链接的 HTTPS 来源一致。GitLab 使用 Secret token 并订阅 Push、Issue、MR、Pipeline 和 Job。Gitea 使用签名 JSON，订阅 Push、Issues、Pull Request 及实例支持的工作流事件。GitHub 如需审查跟进，增加 Pull request reviews 订阅。

### Compose 回调密钥与隔离验证

默认 Compose 传入 `GITHUB_WEBHOOK_SECRET`、`GITLAB_WEBHOOK_SECRET` 和 `GITEA_WEBHOOK_SECRET`。每个连接可以独立选择明文环境变量或挂载文件。使用文件时，连接的 `secretEnv` 保持原名，另设同名加 `_FILE` 的变量为容器内绝对路径，原变量留空。多实例自定义变量需要在 Compose 覆盖文件中显式传入。Webhook 密钥与仓库 API 令牌分别配置。

例如使用以下 Compose 覆盖配置，宿主机目录应只包含供该服务使用的密钥。

```yaml
services:
  tinker:
    environment:
      GITEA_WEBHOOK_SECRET_FILE: /run/tinker-hooks/gitea
    volumes:
      - /etc/tinker/hooks:/run/tinker-hooks:ro
```

密钥文件为单行文本，最多 8192 字节，可带末尾换行。每次投递重新读取。轮换时，在宿主机同一目录内写好新文件并设置读取权限，再原子替换原文件。Docker 单文件绑定挂载在宿主机替换文件后可能仍然读取旧文件。需要在线轮换时请按上例挂载专用目录，已使用单文件挂载的实例需重建容器以加载替换后的文件。密钥不匹配返回 401，文件缺失、不可读或格式错误返回 503，其他连接继续接收。容器健康检查仅检查服务进程，仍需用实际投递验证密钥。

运行 `python3 scripts/test-compose-webhooks.py` 可构建并启动一个随机命名的临时 Compose 项目，使用回环地址、独立数据库和临时密钥验证三平台投递、去重、文件轮换、审批与 Worker 协议。脚本通过 HTTP 模拟 Worker 上报和带签名的三平台回调。三组数据使用相同的仓库编号、提交 SHA 和草稿编号。Gitea 密钥使用独立只读目录挂载，脚本验证宿主机原子替换后旧签名被拒、重复投递无法刷新回执，以及文件清空后恢复并收到新投递的流程。脚本先核对跨平台地址返回 409，再让 CI 失败先于发布回报到达，验证重复回报、CI 恢复、关闭和重开。每个平台处理期间都核对另外两个工作项的状态、错误、草稿地址和提交。结束后移除测试资源。

手动部署额外实例时，同时指定独立的 Compose 项目名（`-p`）、`X_TINKER_CONTAINER_NAME` 和宿主机端口 `PORT`，避免共享数据卷或端口。

若要从旧版 GitHub 接收端演练升级，可指定本地已有的旧镜像标签。以下命令只读取现有容器的镜像名。测试使用独立的 Compose 项目、临时密钥和空数据卷，不挂载现有服务的数据。

```bash
legacy_image=$(docker inspect --format '{{.Config.Image}}' x-tinker)
python3 scripts/test-compose-webhooks.py --upgrade-from "$legacy_image"
```

旧镜像需要支持 GitHub Issue 工作项及 `projects.connections`。脚本会先创建一条合成 Issue，再用当前源码构建的新服务读取同一组测试卷。检查工作项 ID 与待审状态是否保留、旧回执是否失效、重复投递是否去重、新投递是否刷新回执，以及审批前后 Worker 领取次数。升级后的容器也会运行完整的三平台回流检查。该演练不验证线上数据或外部回调网络。若镜像标签可能被复用，请先核对本地镜像 ID 与运行中容器一致。

### 在私有 Gitea 上复跑 P0

在 Linux 仓库根目录安装项目依赖，运行 `pnpm build`。验收使用 Python 3.10+、Docker、Bun、Git、OpenSSL、Bubblewrap 和 flock。脚本使用 Docker 主机网络，临时服务仅监听回环地址，镜像为 `gitea/gitea:28.3.0`。容器内 git 用户需能读取临时证书文件（本次验证宿主机 UID 为 1000）。

```sh
python3 scripts/test-gitea-worker.py
python3 scripts/test-gitea-worker.py --codex
python3 scripts/test-gitea-worker.py --runtime
```

第一条命令用固定输出的测试 Agent 验证真实仓库和 Worker，第二条命令使用已登录的 Codex CLI，会调用模型两次。第三条命令先上报运行时异常并创建修复，再接收签名 Issue，核对派发时补齐的仓库 ID 和重试基线。可组合 `--runtime --codex` 使用本机 Codex。各次验收都创建独立的 HTTPS 实例和私有测试仓库。临时 Issue 要求写入一行平台名称，以便检查实际提交。脚本转发两次相同的签名 Issue 请求，检查首次接收、重复投递和审批前不可领取。首次批准后刻意让验证失败，检查失败工作区和未推送状态，再修改节点验证策略并手动重试。

通过条件包括两次执行基线一致、只有一个草稿、重新回报结果不重复建单、CLI 查到的推送分支和提交与草稿及执行记录一致，以及关闭和重开后工作项同步。脚本还通过 Gitea API 为草稿提交依次写入失败和成功状态，检查工作项显示并清除 CI 错误，每个受测来源只有一个工作项。脚本正常结束或异常退出时清理临时容器、数据和工作区，提交 SHA 仅作为本次运行的标识。该流程不连接公司实例，不修改 GitHub Issue。

在测试 Agent 已写入文件、尚未退出时撤销授权，可用以下命令分别验证节点和服务端的行为。两次演练均要求保留 Agent 修改、不运行验证命令、不推送分支、不创建草稿，并在执行历史中分别记录 `configuration` 和 `cancelled`。

```bash
python3 scripts/test-gitea-worker.py --revoke local
python3 scripts/test-gitea-worker.py --revoke server
```

另可运行 `python3 scripts/test-gitea-worker.py --replace-repository`。脚本在临时 Gitea 中等待发布确认时将旧仓库改名，并在原路径创建新仓库。通过条件是两边均无新增分支和草稿，手动重试在创建工作区前停止。

### 在临时 GitLab CE 和 Runner 上验证交付

沿用上面的 Linux 环境，宿主机还要安装可在 `node:22` 容器内运行的 `gitlab-runner` 二进制文件。本次使用 GitLab CE 19.7.0 和 Runner 19.5.3。使用本机 Docker 默认桥接网络，容器需要能访问宿主机网桥网关。首次启动包含镜像下载和数据库迁移，可能需要几分钟。

```sh
python3 scripts/test-gitlab-worker.py
python3 scripts/test-gitlab-worker.py --codex
python3 scripts/test-gitlab-worker.py --mr-pipeline
```

默认使用固定输出的测试 Agent。加上 `--codex` 会使用已登录的 Codex CLI 执行两次。请在可信的本机 Docker 环境中运行。GitLab 的 HTTPS 端口仅发布到宿主机回环地址。临时 x-tinker 监听回环地址和 Docker 网桥网关，以便接收 GitLab 回调。脚本仅在临时 GitLab 中允许本地回调，并创建测试令牌、私有项目和项目专用 Runner。Runner 在独立容器内以普通用户执行作业，使用临时主目录。

使用 `--mr-pipeline` 可让草稿创建触发 MR 流水线，并通过 CLI 核对来源项目 ID 和分支。服务端读取 [GitLab Pipeline Hook](https://docs.gitlab.com/user/project/integrations/webhook_events/#pipeline-events) 的 `merge_request.source_project_id` 和 `source_branch`。跨项目或缺少来源项目、来源分支时只记录事件。普通分支和标签仍按原始 ref 区分。

脚本检查 Issue 审批、首次验证失败未推送、同一基线重试、重复回报和唯一草稿 MR。Runner 实际检出修复分支，检查 `providers.txt` 后故意失败一次。脚本核对失败日志、提交 SHA 和工作项错误，关闭 MR 后，先在相同提交上创建独立的 `release-check` 分支，再创建与修复分支同名的 Git 标签。脚本订阅 Tag Push Hook，并通过 CLI 核对同一提交的分支和标签推送分别可查。每次都等到 CI 成功，确认原 MR 的失败提示仍在，最后重试原作业。确认错误已清除且 MR 保持关闭后，重开并合并临时 MR，检查工作项进入 `merged` 且对应 Issue 自动关闭。正常结束或测试断言失败时清理实例、Runner、证书和工作区。整个过程不使用公司 GitLab 凭据。

### 领取响应丢失后的恢复

先升级 Server，再升级 Worker。新 Worker 在独占节点目录锁后，将节点 ID 和本轮请求的随机编号写入 `claim.json`。文件不含任务、提示词或密钥。空轮询沿用编号。若 Server 已领取但网络中断，在原目录重新启动 Worker 会用同一编号取回原任务。Server 仅向原节点返回尚未确认、仍处于 `preparing` 的任务，并重新检查项目绑定和 Agent 能力。已取消的任务不会交给 Agent。

工作项页面和 `x-tinker work attempts <工作项 ID>` 会显示领取是否仍待确认（`claimPending`）。这表示服务端已分配任务，但尚未收到节点开始检出的进度。正常的只读核验也会经过这个阶段。若节点离线、暂停领取或缺少原 Agent，`claimBlocker` 提示恢复条件。恢复原节点和 Agent 后，使用原节点目录继续运行，避免重复派发。取消或撤销后不再提示恢复条件。领取编号仅用于节点与服务端交互，运行记录不会显示该编号。

只读核验阶段保留领取记录。Worker 在访问仓库凭据前和核验完成后上报带 `checkingClaimId` 的准备心跳。Server 校验请求编号、取消状态和项目绑定，这类心跳不会确认领取。若此时进程被终止，重启后会重新核验同一任务。只读核验通过后，Worker 在写入仓库缓存或工作区前删除记录。核验失败时先保存失败结果，再清理领取记录。Server 收到普通进度后不再重发。不要复制或手工重建领取记录。若进程在删除记录后、写入发布或结果记录前退出，先核实原进程和工作区，再由管理员确认已停止。兼容旧 Worker 的无编号请求，旧版本无法自动恢复丢失的领取响应。

### 核对执行基线和重试

管理端可以按尝试 ID 操作。先用 `x-tinker work attempts <工作项 ID>` 查看记录，复制目标尝试的 `id`（以 `worker-` 开头）。以下命令分别用于不同情况。

- `x-tinker work resume <尝试ID> --confirm` 确认继续发布草稿 PR。先核对工作区与节点策略。仅接受仍在等待、未终止且节点授权有效的尝试。
- `x-tinker work stop <尝试ID>` 请求终止。排队中的尝试立即结束，已领取的任务需等待节点响应。节点已撤销时，服务端拒绝终止和继续发布请求，CLI 返回 `CONFLICT`。撤销授权无法保证原进程已停止。请在原主机核查进程、工作区和远端发布结果，确认安全后再使用「核查后结束」。
- `x-tinker work reconcile <尝试ID> --confirm` 用于节点已撤销或尝试至少一分钟没有更新的非排队任务。先确认旧进程已停止，远端没有未核实的推送或 PR。此命令将尝试标为失败，不会重试。

已入队的尝试在工作项页面和 `x-tinker work attempts <工作项 ID>` 中显示当前等待原因。服务端按节点离线（`worker_offline`）、暂停领取（节点的 `pauseReason`）、所选 Agent 不可用（`agent_unavailable`）、节点正忙（`worker_busy`）的顺序返回首个匹配的 `queueReason`。无已知阻塞时值为 `null`。条件恢复后，常驻 Worker 可继续领取原任务，无需重新派发。已领取或结束的尝试不显示当前排队原因。

节点列表的 `online` 和尝试记录的 `progressStale` 都按服务端时间计算。节点一分钟内联系过服务端即为在线。已领取且尚未结束的尝试连续一分钟没有有效进度时，页面会区分节点离线和节点在线但本次执行没有进度。尝试记录中的 `workerOnline` 反映节点当前可用性，终态返回 `null`。排队和已结束的尝试不显示进度失联。管理端确认结束前，服务端会重新检查失联时间或节点撤销状态。

每次尝试的 `log` 使用 UTC 时间，工作项的「运行记录」也可查看。管理员确认继续发布时写入 `admin confirmed publication`。首次请求停止时写入 `admin requested stop`，重复请求不追加。管理员核实旧进程已停止并结束悬挂尝试后写入 `admin confirmed stopped`。管理员请求停止或确认继续发布时，运行中的尝试保留上次节点进度时间。节点在确认后继续上报有效的等待心跳时，服务端会刷新进度时间并再次返回继续指令，阶段保持为 `resuming`。升级前的操作不会补记。

返回 `accepted` 表示请求已受理。收到 `CONFLICT` 时重新查看尝试状态。确认发布后仍需检查最终结果。

**按空间核对运行记录**

在具体命名空间执行操作时，控制台会核对运行所属的项目。终止、继续发布和核查后结束都要先核对节点、Agent、运行编号及阶段。如果阶段在弹窗打开后变化，关闭弹窗再查看最新记录。项目移走后，旧空间不能继续读取日志或发送控制指令。已受理的任务继续执行。

CLI 每次调用都要指定空间。先从工作项读取运行记录，再用其中的运行编号和阶段操作。例如，以下停止请求只适用于仍在排队的运行。

```sh
x-tinker work attempts "$WORK_ITEM_ID" --namespace "$SPACE_ID"
x-tinker work stop "$ATTEMPT_ID" --namespace "$SPACE_ID" --if-phase queued
```

`work resume` 和 `work reconcile` 也支持 `--namespace` 与 `--if-phase`，仍需显式提供 `--confirm`。不传空间时查询全部项目，不传阶段时服务端仍检查该操作允许的运行状态。管理令牌本身的权限不变。

使用 `x-tinker work attempts <工作项 ID>` 查看独立 Worker 每次尝试的记录，最新一次排在前面。对照 `base`、`resultSha`、`failureReason` 可以区分实际检出版本、该次交付的提交和节点回报的失败类型。后续审查更新 PR 时原尝试的产出提交保持不变。升级前没有记录的产出和错误类型留空。

领取任务时，Server 根据工作项的仓库标识或 GitHub 公共域名提供 `provider`。节点会在下载前核对本机策略与任务平台。没有来源平台信息的自托管运行时修复仍由节点策略选择平台。对已知来源的任务，成功回报必须使用对应仓库的 GitHub `/pull/<编号>`、Gitea `/pulls/<编号>` 或 GitLab `/-/merge_requests/<编号>` 地址。平台不符时 Server 返回 HTTP 409，保留发布中的任务。核对平台上的实际草稿后，使用原运行 ID 和正确地址补报，避免重复推送。

自定义 Worker 通过 `progress` 在准备阶段或首次进入编辑阶段报告完整的 40 位小写基线 SHA。CI、运行时异常和审查修复必须匹配任务指定版本，Issue 使用本次实际检出的版本。后续进度可省略已确认的基线。等待确认时需要先恢复，再报告 `publishing`，最后才可回传成功。基线不符、跳过确认或未进入发布就回传成功会返回 409。重复上报已结束的任务不会重写结果。

### CI 订阅与重试

- GitLab 请订阅 Pipeline Hook。Job Hook 提供作业明细，单独订阅它不会创建修复任务。
- Gitea Actions 请订阅 `workflow_run`。同一次运行的 `workflow_job` 和指向本仓库 Actions 运行或作业的 `status` 只记事件。外部 CI 的独立 `status` 仍可按项目策略产生工作项。没有分支时使用仓库默认分支，Worker 会核验提交是否属于该分支。
- GitHub 请订阅 `workflow_run`。当 `head_repository.id` 与接收仓库不同、`head_repository` 为 null，或 `pull_request`、`pull_request_target` 运行缺少该字段时，控制台标明来源并仅记录事件，不触发修复或更新草稿检查。其他旧格式运行缺少该字段时沿用接收仓库。

三个平台都会在 Worker 回报 PR 或 MR 时检查已接收的 CI 结果。按仓库和提交关联，较早的尝试晚到仍会保留事件，但不会覆盖较新的结果。

Worker 创建的 PR 或 MR 只关联其专用分支与产出提交匹配的流水线。同一 SHA 上其他分支的成功不会清除当前失败提示。仅提供提交状态、没有可靠分支信息的检查仍按 SHA 汇总。

PR 或 MR 关闭期间，已发布提交的 CI 结果仍会更新工作项的错误提示。CI 不会重开 PR 或 MR，合并后的工作项不再更新。GitLab 重试可能沿用同一流水线 ID。此时使用 `finished_at` 区分新旧结果，时间相同或缺失时按接收顺序处理。

### 修改或撤销审查、关闭或合并 PR

GitHub 需要订阅 `pull_request_review`。收到 `dismissed` 时，仅对应审查 ID 的待处理或可重试任务失效，执行中的 Worker 在下一次进度上报时收到取消信号。已推送的提交保留。事件清理后仍保留撤销标识，避免迟到的审查或 Worker 回填重新创建任务。

Worker 回报发布成功后，工作项会采用已经收到的 PR 或 MR 状态。合并为终态。关闭和重开都带有平台更新时间时，优先采用较新的时间，缺少时间或时间相同时按接收顺序处理。

GitHub 的 `pull_request_review` 订阅需要覆盖提交、编辑和撤销事件。收到要求修改的审查被编辑或撤销的通知后，原审查 ID 的未交付工作项失效。排队任务被取消，执行中的 Worker 会在下次上报进度时收到取消信号。旧的提交事件即使在服务重启后补发，也不会重新建单。其他审查和已发布的 PR 不受影响。要按照新内容继续处理，请提交一条新的审查并重新审批。

关闭或合并会撤销待审批和排队中的审查任务。已经领取的任务在下一次进度上报时收到取消信号。已经完成的推送不会自动回滚。重新打开 PR 不会恢复被撤销的任务。GitHub 审查意见必须匹配原 PR、专用分支和当前提交，同一条意见只产生一个工作项。

### 首次分支推送响应中断

若 Worker 仍在运行而首次推送返回错误，节点不会再次推送。它会检查任务取消信号、本机发布策略、远端专用分支和已有 PR/MR。只有远端分支精确指向本次验证产生的提交，且没有已有关联请求时，才继续创建草稿。已有请求时只核验并回填匹配的开放草稿。无法确定时保留工作区供人工核查。

GitLab 和 Gitea 查询按页读取，分页地址始终由节点按已配置的实例构造，最多读取 1000 页。未能读完时停止发布。此流程不适用于 Worker 进程已退出的情形，重启后的恢复仅执行读取操作。

### 草稿创建响应中断

GitHub、GitLab 或 Gitea 已接收创建请求，但 Worker 没有拿到有效链接时，Worker 会在任务时限内进行一次只读查询。只有查询结果中恰好一条开放草稿的仓库、标题、来源分支、目标分支和提交均吻合，且远端来源分支仍指向该提交，才补报草稿链接。

对于 Issue 任务，Worker 把原始草稿正文（`Closes <Issue URL>`）的 SHA-256 摘要写入发布记录。恢复时核对平台返回的正文，忽略首尾空白。缺失或更改正文会导致恢复失败，即使只是添加说明也需要人工核查。旧版发布记录缺少摘要时沿用原有核验条件。

如果草稿尚未可见、对应记录不唯一或远端已变化，Worker 会保留工作区并报告发布失败。此时先在代码托管平台核查对应分支和草稿，再决定如何处理。不会因为响应中断重新发送创建请求。

### 发布中断后重启

任务在写入发布记录前超时，Worker 直接上报 `timeout`。推送或创建草稿期间超时，Worker 保留发布记录，常驻模式在下一轮自动核验，单次模式需再次运行 `worker start --once`。若远端结果匹配，Worker 补报成功。若核验结束仍无法确认发布，Worker 保留 `timeout` 原因和工作区，便于人工检查。

`claim.json`、`publication.json` 和 `result.json` 应为节点目录内的普通文件。Worker 遇到符号链接、目录或读取异常会停止本轮恢复，不会跳过异常去领取下一项任务。若出现 `Invalid Worker record`，先停止节点，保留目录并检查挂载、文件类型和读取权限。请核对服务端尝试和远端发布状态后再恢复原文件。临时写入文件不能直接用作已完成的记录。

在节点上执行 `x-tinker worker recovery` 可只读检查当前目录的恢复记录。命令使用 `X_TINKER_WORKER_DIR` 指定的目录，不联系服务端、代码平台或 Agent，不修改文件，不输出账号、仓库地址或记录内容。输出反映读取时的状态。常驻进程可能同时更新记录，处理异常前请先停止节点并再次核对。

| `status` | 含义与处理 |
| --- | --- |
| `clear` | 未发现待处理的本地记录。仍需在服务端核对悬挂任务。 |
| `claim_recorded` | 已保存领取请求。空轮询也会留下记录，不能据此认定已经领取。 |
| `publication_pending` | 有发布记录待核验，`attempts` 为已消耗的恢复次数。 |
| `deferred` | 等待平台允许重试，`retryAt` 为 UTC 时间。 |
| `report_pending` | 已有结果待服务端确认，优先补报。 |
| `conflict` | 发布与结果记录不一致。保留两份文件，核对远端草稿和服务端回执。 |
| `invalid` | `record` 指示无法读取或内容异常的记录类别。核对挂载、权限和原始记录。 |

`result.json` 只接受 Worker 生成的结果。运行 ID 格式为 `worker-<UUID>`。成功结果包含 `action`、`id`、`commitSha`、`prUrl`，地址必须是规范的 HTTPS PR/MR 链接，不含凭据、查询参数或片段。失败结果包含 `action`、`id` 和固定的 `reason` 代码。附加字段、自由文本错误或损坏的 JSON 会阻止补报，`worker recovery` 返回 `invalid`。请保留原文件，核对来源和服务端回执，避免直接分享原始内容。

当 `result.json` 与 `publication.json` 同时存在时，Worker 在上报前核对运行 ID。成功结果还须匹配提交 SHA、仓库和平台的 PR/MR 地址格式，追加审查提交时须匹配原 PR 地址。失败结果不能同时带成功信息。收到 `settled: true` 后先删除发布记录，再删除结果文件。

若出现 `Conflicting Worker recovery records`，Worker 保留两份记录并暂停领取。请先停止节点并保留整个目录，核对服务端执行历史、远端分支和草稿。确认来源前请勿删除记录或重新发布。

创建草稿或向已有 GitHub 审查分支追加提交时，Worker 在推送前将任务标识、仓库、分支、Agent 类型、平台、预期提交和适用的 PR 地址写入节点目录的 `publication.json`。记录不包含提示词、令牌和代码。重新启动时，先向 Server 查询原任务状态。若执行已结束，节点核对 Server 保存的提交 SHA 和 PR/MR 地址。回执缺失或不符时保留发布记录，暂停领取。回执匹配时按原结果补报，单次模式到此结束。若仍在发布中，则按当前节点策略只读核验远端。已确认的草稿会补报给原任务。恢复期间不会重跑 Agent、推送分支或创建新草稿。Server 尚未确认的结果保存在 `result.json`，确认前不会领取下一项任务。

GitLab 或 Gitea 的只读核验请求遇到 HTTP 408、429 或 5xx 时，Worker 将有效的 `Retry-After` 秒数或 HTTP 日期转换为时间戳，写入 `publication.json`。单次等待最长一小时。等待期间仍向 Server 同步状态，支持取消和确认已有回执。重启不会提前请求平台或消耗核验次数。单次模式提示 `deferred until` 时可在所示 UTC 时间后重新运行。缺失、无效或已过期的时间沿用正常轮询间隔。

当发布结果待核验，且查询遇到网络中断、HTTP 408、429、5xx、草稿列表格式异常或只读 Git、GitHub CLI 命令失败时，Worker 会保留核验记录。恢复阶段最多尝试三次，每次查询前先把次数写入节点目录。常驻模式在下一轮轮询时继续。使用 `worker start --once` 时，若提示 `Recovery journal retained`，可再次执行同一命令继续核验。恢复期间不会再次创建草稿或领取其他任务。取消、节点策略撤销、明确的 HTTP 403 或确认结果不符时不做额外重试。达到上限仍不能核实时会报告失败，请先到平台核对分支和草稿。

崩溃恢复后保留工作区供核查。若仅完成推送、没有匹配草稿、权限已撤销或核验失败，Worker 会回报失败，需人工核查后再处理。开始发布前崩溃或节点数据卷丢失仍需人工核对。

### 审查分支与发布授权

Agent 完成验证后，Worker 在发布、推送、创建草稿和重试创建前重新读取本机策略。撤销发布、收紧确认要求、更改提供方、凭据别名或 Git 用户后，本次发布会停止。已经完成的远端操作仍然保留。

追加提交只支持原仓库的开放 GitHub PR。推送前，Worker 使用节点的 `gh` 授权读取该 PR 的指定审查，核对审查 ID、`CHANGES_REQUESTED` 状态、原提交和批准时的正文摘要，再向 Server 检查取消信号。查询失败、审查已撤销或正文已修改都会阻止推送。需要改动原审查内容时，请重新提交一条审查并审批新工作项。升级时同步重启 Worker，旧队列中缺少审查 ID 或摘要的任务无法发布，已推送结果仍可只读核验。

追加提交成功后，原工作项跟踪新提交及其 CI 结果。基于旧提交的其他待审批、排队和失败审查任务失效，不能继续领取或重试。原执行记录仍保留当次产出的提交和失败原因。

如果推送已经完成，PR 关闭或合并通知可能先于 Worker 成功回报到达。服务端会核对原 PR、分支和原提交，再记录追加提交，保留关闭或合并状态。重复回报不会重开 PR。手动重开后，新的审查应针对最新提交。

推送时要求远端分支仍指向获批的 SHA，新提交直接以该 SHA 为父提交。远端分支已删除、回退或前移时禁止覆盖。推送响应中断或 Worker 崩溃后，只读检查原 PR 地址、分支、仓库归属和提交，并核对 Git 远端分支。完全匹配才补报成功。重启不会重新推送。PR 已关闭、合并或分支有其他变动时，需人工核查。
