# 多人同步看 B 站 · Rust 技术设计 v1.1

**交付目标**　两位用户分别用 Chrome 和 Edge 打开同一条 B 站桌面网页视频。甲创建房间并发出服务器地址和房间码，乙加入。甲暂停、快进、后退、改倍速或切换分 P 后，乙的播放器自动跟随。同一台 Linux 服务器可同时运行多个独立房间。

## 1　部署什么

需要一个常驻的**房间协调服务**。每个浏览器从 B 站加载视频，使用各自的网络和账号。Linux 服务保存每个房间的当前视频、播放位置、播放状态、房主身份和成员连接，广播小型控制消息。成员数增加主要消耗服务端连接数和消息吞吐。即使大家选择不同清晰度，只要视频版本和时间轴一致，就可以同步。

| 模块 | 首版选择 | 职责 |
|---|---|---|
| Linux 入口 | 域名、Caddy、HTTPS/WSS | TLS 终止，将请求转到本机 Rust 端口 |
| 协调服务 | Rust stable、Tokio、Axum（启用 ws）、Serde / serde_json、tracing | 创建房间、管理连接、鉴权、维护时间轴、广播、记录指标 |
| 房间存储 | 进程内房间表，每房间一个 Tokio 任务 | 同一实例承载多房间。首版重启后房间失效，客户端提示重新建房 |
| 浏览器扩展 | TypeScript、WebExtensions、按浏览器生成 Manifest V3 清单 | 房间控制页负责网络，内容脚本负责播放器 |
| 视频源 | B 站桌面普通 BV 点播页 | 用户本地播放。首版覆盖单 P、多 P，直播、番剧、嵌入页及移动浏览器另行适配 |

首版无需数据库、Redis、转码器或媒体中继。每台自建服务器独立管理自己的房间，用户输入形如 `https://watch.example.com` 的地址；插件据此使用同源 HTTPS 接口与 WSS 连接。两个实例上的同一房间码代表不同房间。

## 2　房主与观众

| 动作 | 创建者 | 加入者 | 服务端行为 |
|---|---|---|---|
| 播放、暂停、拖动、快进、后退、倍速 | 操作 B 站原生播放器 | 跟随 | 只接受当前房主会话的指令 |
| 更换视频或分 P | 在绑定标签页打开支持的视频 | 跟随导航 | 验证媒体标识，增加媒体代数，广播新快照 |
| 音量、静音、全屏、清晰度 | 本地设置 | 本地设置 | 不广播 |
| 卡顿、自动播放受限 | 显示本机状态 | 显示本机状态 | 观众状态不能改变房间时间轴 |
| 离开 | 可主动结束房间 | 可退出 | 结束房间通知所有人。观众退出后解除本地跟随 |

加入者手动拖动或暂停时，扩展在操作完成后按最新快照恢复，并显示“正在跟随房主”。网页上的按钮、快捷键即使仍可触发，也无法更改房间权威状态。任何人均可在插件中退出跟随；离开后恢复自由播放。

建议首版每个浏览器配置文件同时加入一个房间，只绑定一个视频标签页。加入者确认“加入并打开视频”后使用专用视频标签页，保留其他已打开的网页。

## 3　扩展如何工作

1. 用户点工具栏按钮，打开**独立的扩展房间页**。该页在观看时保持打开，持有 WebSocket 和会话凭证。工具栏弹窗关闭不影响连接。房间页显式提示关闭后将断开，休眠、恢复或重新打开时执行重连。
2. 房间页通过扩展消息与绑定标签页中的内容脚本通信。核对 tabId、frameId 和媒体代数。内容脚本只绑定 B 站主框架，不向网页注入会话凭证。用定向消息传输同步指令。
3. 在 Chromium 与 Firefox 之间复用协议、校时、播放器适配和房间页。分别验证清单、权限及消息 API。首轮验收桌面 Chrome、Edge，第二轮 Firefox；Safari 单独打包和验证。选择常驻房间页可以减少对不同浏览器后台生命周期的依赖。[Chrome WebSocket 生命周期](https://developer.chrome.com/docs/extensions/how-to/web-platform/websockets) · [MDN 后台清单差异](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)
4. 内容脚本的匹配范围限定在 `https://www.bilibili.com/*`，运行时仅在支持的路径且绑定房间时启用。自建服务域名在用户点击连接时按实际 origin 申请可选 HTTPS 主机权限；扩展页的连接策略需允许所支持的 HTTPS/WSS 端点。在 Chrome、Edge、Firefox 分别验证首次授权、拒绝和更换域名。[Chrome 内容脚本](https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts)

### B 站播放器适配器

统一暴露 readMedia、readPlayback、applySnapshot、subscribe、dispose。第一个实现只解析标准 BV 页，规范标识为 `{site:"bilibili", bvid, part}`（未指定分 P 时 part=1）。双方根据经过校验的标识构造规范页面地址；过滤分享参数及起播时间，房间快照决定起播位置。找不到对应视频、分 P 或可播放源时，向该成员明确显示原因。

在主播放器区域选择实际播放的 HTMLVideoElement，监听 loadedmetadata、playing、pause、seeked、ratechange、waiting、ended。以 MutationObserver 配合路由检查处理同页切 P、播放器重建和前进后退。切换时解绑旧元素，递增本地绑定代数；等新元素和媒体标识都就绪后应用最新快照。不要把预览视频当主视频。具体 DOM 选择器、切 P 后地址更新时机和清晰度切换行为须用实页验证，集中封装在适配器。

房主在 seeked 后发送最终绝对位置，快进和后退均按此处理。房主持续缓冲时短暂去抖后发送“冻结当前位置”，恢复 playing 时重新锚定；正常播放中每两秒用实测位置校准一次。观众缓冲只影响本机。程序应用快照时记录预期目标和操作代数，直到匹配事件或超时后再解除抑制，避免异步 seeked、ratechange 被当作新的用户动作。

## 4　房间、身份与接口

默认每个房间仅一名房主。创建时用系统安全随机源分别生成邀请用房间码（建议 16 位 Base32，界面可分组显示）及独立房主密钥（至少 128 位随机值）。创建者可分享服务器地址和房间码；房主密钥留在扩展侧。服务端保存密钥摘要，认证通过后将角色绑定到连接。忽略客户端自报的角色。房间码持有者只能作为观众加入。

| 接口或消息 | 方向 | 行为 |
|---|---|---|
| POST /v1/rooms | 创建者 → 服务 | 提交媒体标识及初始位置；创建暂停状态的房间，返回 roomCode、hostToken。房主连上后立即报告实测状态 |
| GET /v1/ws | 双方 → 服务 | 升级 WebSocket；首帧 hello 提交协议版本、roomCode、可选 hostToken。通过认证后返回 welcome、角色、完整快照 |
| clock.ping / clock.pong | 双向 | 返回客户端探测编号、服务端接收与发送时刻 |
| host.set | 房主 → 服务 | 携带 cmdId、mediaEpoch 和绝对播放状态。校验角色、当前房主连接及媒体代数后提交 |
| host.media / host.close | 房主 → 服务 | 切换媒体并设置初始暂停位置，或关闭房间 |
| room.state / room.closed / error | 服务 → 成员 | 完整状态广播，或告知关闭、无权限、房间失效、协议不兼容等原因 |

以房间任务单线程顺序处理命令；每次提交产生递增 rev 并广播。同一房主密钥重连时新会话取代旧会话并使旧连接失去写权，旧连接的延迟断开通知不得冻结新会话。每个房主会话缓存近期 cmdId 用于去重；重连后丢弃待发旧动作，以服务端快照为准。用有限长度的连接发送队列，慢成员可合并中间状态并获取最新完整快照。注册订阅与获取入房快照在房间任务内连续完成，防止加入瞬间漏状态。

**广播样例**（以下 BV 号仅作格式示意）

```json
{
  "v": 1, "type": "room.state", "rev": 48, "mediaEpoch": 3,
  "media": {"site": "bilibili", "bvid": "BV1xx411c7mD", "part": 2},
  "mode": "playing", "positionSec": 125.4, "rate": 1.5,
  "anchorServerMs": 842100, "hostOnline": true
}
```

positionSec 是 anchorServerMs 时的位置。anchorServerMs 为服务进程启动以来的单调毫秒。进程重启后所有旧房间失效。校验有限数值、非负位置、支持的倍速和合法分 P。接收端按 rev 忽略重复及过期快照；mediaEpoch 变化时取消旧媒体的所有待执行操作。

## 5　同步算法与失败处理

**校时。** 客户端使用 performance.now()，记录发送 t0 和接收 t3；服务端返回同单位单调时刻 t1、t2。服务端相对于本地的偏移估计为 ((t1−t0)+(t2−t3))/2。初次连接采集 5 次，优先选择往返耗时较低的样本。每 15 秒重新采样，唤醒和重连时重新校准。房主命令携带采样位置、倍速、模式及换算后的服务端采样时刻；服务端限制时间戳偏差，异常值回退到接收时刻。

**求目标位置。** 播放时，目标秒数 = positionSec + max(0, 估算服务端当前毫秒 − anchorServerMs) × rate / 1000；暂停、卡顿或结束时取 positionSec。应用前检查媒体标识、元数据、可定位范围与视频时长。延迟加入即使用当前推算位置。

**纠偏初值。** 前台每 500 毫秒检查一次。误差小于 0.20 秒时恢复房主倍速；0.20 至 1.0 秒时向追赶方向调整本地倍速，幅度上限为房主倍速的 5%；超过 1.0 秒时直接设置 currentTime。暂停、明确拖动、切片及首次入房直接定位。实现时在房主显式跳转的广播里增加 cause=seek，避免将短距离拖动当作自然漂移。以上为待测试的参数。[MDN currentTime](https://developer.mozilla.org/zh-CN/docs/Web/API/HTMLMediaElement/currentTime)

**自动播放。** 捕获 play() 的拒绝结果，若为 NotAllowedError，在视频页展示“点击开始同步”。在此次点击处理函数中直接播放并对齐最新目标，不能依赖点击扩展弹窗向网页传递用户手势。[MDN play()](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/play)

**断线规则。** 双方每 15 秒发送心跳，连续 45 秒无响应视为失联。房主连接明确关闭或超时后，服务按检测时刻冻结时间轴并广播；保留房主重连资格 120 秒，逾时结束房间。观众断线本地暂停，以 1、2、4、8 秒递增并加随机抖动重连，间隔上限 15 秒；恢复时取新快照。房主重连后先对齐冻结位置，由房主主动继续。服务已重启或房间已关闭时结束重试并提示。首版无自动接任房主机制。

## 6　Linux 上线与运行

建议单进程监听 127.0.0.1:8787，经 systemd 以专用非特权用户运行，设置 Restart=on-failure。将域名解析到服务器，启用证书并开放反向代理入口。使用 Caddy 时可从以下配置开始，将示例域名替换为自己的域名。[Caddy 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) · [Axum WebSocket](https://docs.rs/axum/latest/axum/extract/ws/index.html)

```caddyfile
watch.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

- 输入的服务地址必须由用户明确选择。服务端只处理媒体标识，客户端仅导航到允许的 B 站规范 URL。日志隐藏房间码、密钥和认证首帧；凭证不进 URL，不发送 B 站 Cookie。
- 限制建房频率、每 IP 连接数、每房人数、帧大小（起点 8 KiB）和未认证连接等待时间（起点 5 秒）。校验握手 Origin，并按目标浏览器验证扩展来源格式；Origin 仅作为附加校验。房主操作始终校验会话。
- 提供 /healthz。记录活跃房间、当前连接、广播延迟、队列溢出和断线次数。房间创建后若无人认证，建议 120 秒回收。应用重启前可广播维护通知。
- 容量按压测确定。消息流量粗估：每秒快照数 × 平均快照字节数 × 订阅人数。例如 100 个房间、每房 10 个连接、每两秒一次 400 字节快照，出站净载荷约 200 KB/s，另计 TLS、心跳及突发操作。需要多进程时先确保同一房间路由到唯一权威进程，再设计跨进程发现与故障恢复。

## 7　开发顺序与验收

| 阶段 | 可交付结果 | 验收方法 |
|---|---|---|
| 1．B 站适配验证 | 本地扩展识别视频、切 P、读取与设置播放器状态 | 选择单 P、多 P 各一条公开点播，在目标浏览器验证播放、拖动、倍速、清晰度切换与元素重绑 |
| 2．Rust 协议 | 独立进程运行，支持建房、认证、广播和超时回收 | 同时创建 A/B 两房；A 的观众直接发送 host.set、host.media、host.close 均被拒，B 的状态不变 |
| 3．双端联调 | Chrome 创建，Edge 加入；互换角色复测 | 延迟加入、暂停、向前或向后跳 30 秒、切 P、换片均跟随。观众改音量不影响房主 |
| 4．异常与精度 | 可辨认网络故障、播放受限及房主离开 | 测断网重连、重复命令、快速连续切 P、过期连接、后台唤醒、无观看权限。观众卡顿恢复后回到当前进度 |
| 5．Linux 部署与兼容 | 通过公网域名使用，完成压测和浏览器矩阵 | 用 100 房 × 10 个连接作为首轮压测场景，记录 CPU、内存及广播 P95。Firefox 通过同套实测后列入支持清单 |

**建议首版通过线。** 在两台独立设备、前台播放、视频均已缓冲且 RTT ≤ 100 ms 的环境，连续播放 10 分钟，每秒对相同服务端时刻的播放器位置采样，绝对误差 P95 ≤ 0.5 秒；主动拖动后 2 秒内回到 ±0.5 秒。另行记录后台、网络抖动与缓冲场景的恢复耗时。这些是验收目标，尚无实测结果。

## 8　项目目录与构建部署

项目根目录命名为 `watch-sync/`，作为一个 Git 仓库。`server/` 和 `extension/` 放在同一个根目录下，各自管理依赖、构建产物和运行环境。两端通过 HTTPS / WebSocket 通信，共同遵循 `protocol/` 的协议约定。

```text
watch-sync/
├── Cargo.toml                  # Rust workspace，包含 server
├── Cargo.lock                  # 后端依赖锁文件，提交到 Git
├── README.md                   # 开发、构建和运行说明
├── .gitignore                  # 排除构建产物、实际配置和密钥
│
├── server/                     # Rust 后端服务
│   ├── Cargo.toml
│   └── src/
│       ├── main.rs             # 加载配置、启动服务、注册路由
│       ├── config.rs           # 监听地址、人数限制和超时配置
│       ├── state.rs            # 全局房间表和共享状态
│       ├── error.rs            # 错误类型与响应
│       ├── protocol.rs         # Rust 请求、响应及 WebSocket 消息类型
│       ├── auth.rs             # 房主密钥生成、摘要和校验
│       ├── routes/
│       │   ├── mod.rs
│       │   ├── rooms.rs        # 创建房间 HTTP 接口
│       │   ├── ws.rs           # WebSocket 握手入口
│       │   └── health.rs       # 健康检查
│       ├── room/
│       │   ├── mod.rs
│       │   ├── model.rs        # 房间、成员和播放状态
│       │   └── actor.rs        # 顺序处理房间命令、权限与广播
│       └── session.rs          # 单条连接的认证、心跳和消息收发
│
├── extension/                  # TypeScript 浏览器插件
│   ├── package.json            # 前端依赖、开发和打包命令
│   ├── package-lock.json       # npm 依赖锁文件，提交到 Git
│   ├── tsconfig.json
│   ├── vite.config.ts          # 扩展多入口构建及清单输出配置
│   ├── manifests/
│   │   ├── chromium.json       # Chrome、Edge 扩展清单
│   │   └── firefox.json        # Firefox 扩展清单
│   ├── public/
│   │   └── icons/
│   └── src/
│       ├── background.ts       # 工具栏点击、打开或聚焦房间页
│       ├── room-page/
│       │   ├── index.html
│       │   ├── main.ts         # 建房、入房、成员和连接状态界面
│       │   └── style.css
│       ├── connection/
│       │   ├── client.ts       # WebSocket 收发、心跳和重连
│       │   └── session.ts      # 服务器地址、房间码和身份保存
│       ├── content/
│       │   ├── index.ts        # 视频页入口、标签页消息通信
│       │   └── overlay.ts      # 跟随状态及点击开始同步提示
│       ├── adapters/
│       │   ├── types.ts        # 站点适配器接口
│       │   └── bilibili.ts     # B 站播放器识别、控制和切 P
│       ├── sync/
│       │   ├── clock.ts        # 客户端与服务端校时
│       │   ├── host.ts         # 采集房主操作并上报
│       │   └── follower.ts     # 应用快照、纠偏和防止事件回传
│       └── protocol.ts         # TypeScript 消息类型
│
├── protocol/                   # 两端共同遵循的协议约定
│   ├── README.md              # 字段、权限、消息顺序和错误码
│   └── examples/              # 创建、认证和同步等 JSON 样例
│
├── deploy/
│   ├── Caddyfile              # HTTPS/WSS 反向代理配置
│   ├── watch-sync.service     # systemd 服务配置
│   └── config.example.toml    # 后端配置示例
│
└── docs/
    └── technical-design.md    # 本技术设计文档
```

### 模块职责与调用关系

| 模块 | 职责与运行位置 |
|---|---|
| `server/src/room/actor.rs` | 运行在 Linux 服务内。每个房间对应一个房间任务和一份状态，串行处理控制命令、更新权威时间轴并广播。一个服务进程管理多个房间 |
| `server/src/session.rs` | 运行在 Linux 服务内。管理用户连接，将认证后的消息送入对应房间，退出时通知房间任务 |
| `extension/src/room-page/` | 运行在独立扩展页。持有 WebSocket、房间身份和校时结果，通过扩展消息向绑定视频页发送同步信息 |
| `extension/src/content/` | 运行在绑定的视频页。连接站点适配器和同步逻辑，接收房间页消息并回报播放器状态 |
| `extension/src/adapters/` | 运行在视频页。封装各站点播放器差异，首版提供 B 站实现 |
| `extension/src/sync/clock.ts` | 在房间页执行校时；向视频页传递最新快照与当前目标位置。视频页需要持续推算时，按本地接收时刻重新锚定，避免直接混用两个页面的 performance.now() 时间原点 |
| `extension/src/sync/host.ts`、`follower.ts` | 运行在视频页。采集房主实际操作，或让观众播放器跟随目标时间轴 |
| `protocol/` | 保存两端共享的协议规范和 JSON 样例。Rust 与 TypeScript 分别实现消息类型，并用相同样例验证字段和行为一致 |

后续新增视频网站时，在 `adapters/` 增加实现，再接入站点识别和扩展域名权限。先完成 B 站在两台电脑上的同步验收，再扩展站点。

### 构建与交付约定

根目录的 `Cargo.toml` 用于声明 workspace，并将 `server` 纳入成员；后端可执行包名统一为 `watch-sync-server`。插件的 npm 配置保存在 `extension/package.json`。建议开发时使用以下命令约定，实现时为插件补齐对应的构建脚本。

| 组件 | 在项目根目录执行的命令 | 产物与用途 |
|---|---|---|
| 后端开发运行 | `cargo run -p watch-sync-server` | 启动本地 Rust 服务 |
| 后端发布构建 | `cargo build -p watch-sync-server --release` | 生成 `target/release/watch-sync-server`；构建目标系统和架构需匹配 Linux 服务器 |
| 插件依赖安装 | `npm --prefix extension ci` | 按锁文件安装插件依赖 |
| Chrome / Edge 打包 | `npm --prefix extension run build:chromium` | 输出 `extension/dist/chromium/` |
| Firefox 打包 | `npm --prefix extension run build:firefox` | 输出 `extension/dist/firefox/` |

每个浏览器的输出目录包含 `manifest.json`、对应浏览器支持的后台脚本以及插件页面、内容脚本和图标。清单与脚本输出由构建配置共同生成。`target/`、`extension/node_modules/` 和 `extension/dist/` 加入 `.gitignore`。

Linux 部署交付后端可执行文件、实际配置以及 `deploy/` 中的反向代理与 systemd 配置。每位用户在自己的浏览器安装插件，填入服务器地址后建房或入房。开发者可以在同一仓库内同步修改和提交两端协议与实现，部署时分别更新后端及插件。

**版本记录**　v1.1 于 2026-12-02 补充同仓库目录结构、模块职责、构建命令约定和部署产物说明。目录及命令属于开发约定，具体构建脚本需在项目实现时落地。

