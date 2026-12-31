# 生态接入与共享组件评估

2026-12-31 · 五个仓库的本地工作树。三条业务链路已做隔离联调，尚未切换生产。x-connect 提供规范和 SDK，各应用直接通信，没有新增中心服务。

## 调用关系

箭头表示调用方向。三个调用独立授权，不会因上游任务导入而自动逐级触发。

| 消费端 → 提供端 | 能力 | 触发条件与结果 | x-cart |
| --- | --- | --- | --- |
| x-tinker → x-cartographer | task.read 1.0 | 维护者按编号补录缺失的待办，保留签名 Webhook | REL-001，TASK-3704、3706 |
| x-tinker → x-arbiter | repository.repair 1.0 | 仅显式选用节点且通过审批的受支持修复。独立 Worker 仍为首选 | REL-002，[执行设计](x-arbiter-dev-next-design.md) |
| x-arbiter → x-herald | model.catalog 1.0 | 摘要、综合及向量请求前核对模型授权。推理沿用网关 API | REL-003，TASK-3707、3708 |
| x-tinker → x-connect | 只读 TypeScript 客户端 | 构建期使用源码快照，联合测试逐字节核对 | REL-004，TASK-3705 |

x-cart 任务只记录审批决定。仓库 Issue、CI 和运行时异常的执行入口保持独立。没有给 x-herald 提供任务写权限，没有向模型目录发送任务内容。执行节点不会因为已接入目录就自动替换本机 Agent 的模型配置。

## 启用任务补录

1. 在 x-cartographer 按该仓库 `docs/x-connect.md` 配置 `XCART_CONNECT_FILE`。为对应工作空间创建独立连接，限定产品列表。提供端只保存专用随机令牌的 SHA-256 摘要。启用 HTTPS，确保提供端看到的请求 URL 与配置中源地址相同。只暴露该规范所需的发现和读取路径。
2. 在 x-tinker 的项目设置中绑定同一产品。每个产品只允许匹配一个项目。将专用令牌以只读文件挂载到服务容器。下面的示例中，`default` 是默认命名空间，自定义空间需用实际 ID。实例和连接 ID 必须与提供端一致。
3. 合并下列 Compose 覆盖配置并重启 x-tinker。在「工作项 → 从 x-cart 导入」选择项目，输入任务编号。没有授权映射的空间不会出现该入口。

```yaml
services:
  tinker:
    environment:
      X_TINKER_CART_CONNECT: >-
        {"origin":"https://cart.example.org:9443","instance":"cart-1","connection":"reader_1","projects":[{"projectId":"demo","namespaceId":"default","productId":"PROD-005"}]}
      X_TINKER_CART_CONNECT_TOKEN_FILE: /run/secrets/cart-read
    volumes:
      - /etc/x-tinker/cart-read:/run/secrets/cart-read:ro
```

一次读取只有 10 秒预算，每份响应最多 64 KiB。匿名核对实例，再用专用 Bearer 和连接 ID 核对能力、资源及任务。只接受指定产品的 `todo`。写入前复查本地绑定，并按现有 Webhook 使用的任务键去重。再次导入只打开已有工作项，不刷新标题、不覆盖拒绝、不恢复关闭的工作。任务状态是读取时的快照，实时变化仍依赖 Webhook。一个实例应只接同一个 x-cart 任务编号域，避免同号任务跨来源碰撞。

紧急撤销时从 x-cartographer 授权文件中移除连接。移除 x-tinker 的读取配置并重启会隐藏入口，已有记录保留。该配置与 TASK-3252 的共享 Webhook 发布相互独立。

## 执行和模型

- 修复节点按[部署说明](README.md#app-connect-执行与停用)启用。给调用、审批和发布分别配置凭据。先预检，再按项目选用。排空前保留原连接供对账使用。
- x-herald 按其 `docs/x-connect.md` 设置 `X_HERALD_X_CONNECT`，绑定虚拟密钥 ID、连接 ID 和独立目录令牌摘要。当前每个实例只支持一条预绑定。目录仅列出可确认授权的别名。
- x-arbiter 在原有 `ARBITER_HERALD_ORIGIN`、推理凭据和模型之外，设置 `ARBITER_HERALD_CONNECT_INSTANCE`、`ARBITER_HERALD_CONNECT_CONNECTION`、`ARBITER_HERALD_CONNECT_TOKEN_FILE`。目录凭据使用独立私有文件。启用后，实例不符、权限失效或模型不可用时停止请求。推理权限仍由网关独立检查。停用数据传输时应撤销推理权限或禁用相应能力，单独移除目录配置可能恢复旧调用方式。

## 可复验入口

同级检出五个仓库、安装各自依赖后，在 x-tinker 根目录执行 `bash scripts/test-ecosystem.sh`。需要 Linux、Bun、Node.js 24+、Git、OpenSSL 和 Bubblewrap。设置 `CHROMIUM` 为浏览器路径、`PLAYWRIGHT_CORE` 为模块路径可同时验证 320 和 1280 像素界面。

- x-cart 测试使用临时 HTTPS 证书、两个临时数据库、真实产品和任务 API，检查越权、撤权、去重、人工拒绝以及关闭事件优先级。
- 模型测试使用真实目录处理器和 x-arbiter 消费端，授权库与模型输出为测试替身。撤权后断言未发出推理请求。
- 修复测试使用临时 Git 裸仓和测试 Agent，模拟草稿 API，覆盖丢响应、重启查回、排空及撤权。

x-connect 当前为私有工作树。升级时在核对变更后将其 `src/read-only.ts` 同步到 `apps/server/src/vendor/x-connect-read-only.ts`，随后运行联合测试。待 SDK 发布可固定版本使用包依赖。

## 公共组件取舍

| 候选 | 代码证据 | 建议 |
| --- | --- | --- |
| x-connect | 两条只读链路共享实例、连接和授权校验，修复另需幂等与对账 | 优先发布无运行时依赖的只读入口。保留独立的修复及持久化模块，避免把 SQLite 带进只读客户端 |
| x-design-tokens | x-tinker、x-cartographer、x-herald、x-sage 四份 CSS 完全相同 | 最先抽取。先发布 CSS 和版本记录，保留应用内主题选择、排版与组件。以浅色、深色和窄屏视觉回归验证 |
| x-ui | x-tinker 的 components/ui、x-cartographer 的 packages/ui 和 x-herald 的 shared/components/ui 都有 React、Radix 和 cva 的按钮实现 | 第二步比较 Button、Badge、Input 的属性、焦点、禁用和错误反馈。先试两个消费端，保留业务表单和路由在各自项目 |
| x-core | 当前本地目录为空。x-cart 产品摘要仍写 Rust Agent 核心，但 x-cartographer 的 docs/design/x-core-boundary.md 记录了用户对纯技术基础库的澄清 | 采用纯技术定位。候选为有界读取、取消和截止时间。先核对两处相同语义和错误路径，按运行时独立发包。暂不规定全部应用依赖 Rust |
| x-agent 或 x-harness | x-agent 本地 Git 库尚无提交。x-tinker 的 native-worker.ts 管非交互执行，x-arbiter 的 harness/types.ts 区分结构化、终端和历史，x-herald 的 ai-agent 管模型工具循环，x-artificer 已有 Rust Agent 实现 | 若只复用命令行工具探测，建议命名 x-harness，先共享工具标识、版本、能力和脱敏测试样例。沙箱、工作目录、凭据、审批、发布和会话恢复各自保留。暂不开第二个完整 Agent 内核 |
| x-share | 当前同级目录没有此库。协议、CSS、Agent 和底层 IO 的发布节奏及权限不同 | 暂不建立综合依赖包。需要统一入口时用包目录和命名空间，各包可独立升级和回退 |

四份设计变量文件的 SHA-256 均为 `257507ca2f4c86256be729a3245fefcec0460ec091d7de5bc5b0e623438b4cfb`。可从 x-tinker 根目录复核。

```sh
sha256sum apps/ui/src/xartifact-tokens.css \
  ../x-cartographer/packages/ui/src/xartifact-tokens.css \
  ../x-herald/packages/ui/src/shared/styles/xartifact-tokens.css \
  ../x-sage/apps/viz/src/xartifact-tokens.css
```

这次只登记有实现依据的连接。候选共享包名称均为建议，没有创建额外仓库或登记虚构的生产依赖。
