# WatchSync

多人同步观看 B 站桌面 BV 视频：Rust 房间协调服务 + TypeScript 浏览器扩展。

当前已实现 Chromium 播放器适配、v1 协议、Rust 房间服务、播放同步和房间页自动重连。Chrome / Edge 实页联调仍待完成。

- [技术设计 v1.1](docs/technical-design.md)：用户提供的原始设计，保留原文。
- [开发计划](docs/development-plan.md)：设计分析、实施阶段、验收标准和风险处理。
- [适配验证记录](docs/adapter-validation.md)：当前验证结果、浏览器实测步骤和待完成项。
- [协议 v1](protocol/README.md)：身份、消息、时间轴、错误与重连约定。
- [服务端验证记录](docs/server-validation.md)：房间状态机、HTTP/WebSocket 检查与当前交付边界。

## 运行 Rust 服务

需要 Rust 1.90+，在项目根目录执行：

```powershell
cargo run -p watch-sync-server
```

默认监听 `127.0.0.1:8787`。通过 `http://127.0.0.1:8787/healthz` 检查状态，`/metrics` 查看无身份标签的运行指标。房间保存在内存中，进程重启后失效。

需要浏览器访问时，复制并编辑 `deploy/config.example.toml`，在 `allowed_origins` 填入浏览器扩展页显示的实际 `chrome-extension://扩展ID`，通过 `WATCH_SYNC_CONFIG` 指定配置路径：

```powershell
Copy-Item deploy/config.example.toml deploy/config.local.toml
# 先编辑 deploy/config.local.toml 的 allowed_origins
$env:WATCH_SYNC_CONFIG = "deploy/config.local.toml"
cargo run -p watch-sync-server
```

扩展按设计要求访问 HTTPS/WSS，需在 Rust HTTP 端口前配置受信任的 TLS 反向代理。当前不会自动申请证书或配置服务器。直连 HTTP/WS 仅供本地命令行及集成测试。

服务端提供建房、房主认证、状态广播、切片、关闭、心跳、校时和超时回收。无 Origin 的协议工具可连接；有 Origin 的建房/升级请求必须匹配配置。默认不信任转发 IP；若配置 `trusted_proxy_ips`，代理必须覆盖 `X-Forwarded-For` 为一个客户端 IP，且 Rust 端口只能由受信任代理访问。

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo build -p watch-sync-server
```

`Cargo.lock` 已生成并保存在项目中，CI 使用锁定依赖。Windows 开发构建不能直接部署到 Linux，需针对目标系统重新构建。

### 服务端命令

```bash
watch-sync-server serve --config /path/to/config.toml
watch-sync-server config check --config /path/to/config.toml
watch-sync-server config allowed-origins list --config /path/to/config.toml
watch-sync-server config allowed-origins add chrome-extension://abcdefghijklmnopabcdefghijklmnop --config /path/to/config.toml
watch-sync-server config allowed-origins del chrome-extension://abcdefghijklmnopabcdefghijklmnop --config /path/to/config.toml
watch-sync-server config listen set 127.0.0.1:8787 --config /path/to/config.toml
```

`--config` 优先于环境变量 `WATCH_SYNC_CONFIG`。在 Linux 上，`config` 子命令在两者都未指定时编辑 `/etc/watch-sync/config.toml`。请先复制配置示例，并把示例中的扩展 ID 换成实际值。配置修改经校验后写入，重启时生效。房间存在内存中，重启会让当前房间码失效。

### 在 Linux 上常驻

所附 systemd 单元以非特权用户运行服务，读取 `/etc/watch-sync/config.toml`。

```bash
cargo build --release --locked -p watch-sync-server
sudo install -m 0755 target/release/watch-sync-server /usr/local/bin/watch-sync-server
sudo install -d /etc/watch-sync
# 首次安装时复制配置。已有部署请使用正在使用的配置。
sudo install -m 0644 deploy/config.example.toml /etc/watch-sync/config.toml
sudo watch-sync-server config allowed-origins add chrome-extension://abcdefghijklmnopabcdefghijklmnop
sudo install -m 0644 deploy/watch-sync.service /etc/systemd/system/watch-sync.service
sudo systemctl daemon-reload
sudo systemctl enable --now watch-sync.service
curl -fsS http://127.0.0.1:8787/healthz
```

安装后可用 `watch-sync-server service status` 查状态，或用 `sudo watch-sync-server service start`、`stop`、`restart` 管理服务。实时日志用 `journalctl -u watch-sync.service -f`。

## 构建与检查

扩展需要 Node.js 22.19+ 和 npm。在项目根目录执行：

```powershell
npm --prefix extension ci
npm --prefix extension run typecheck
npm --prefix extension test
npm --prefix extension run build:chromium
```

构建产物位于 `extension/dist/chromium/`。`dist` 与 `node_modules` 不提交，`package-lock.json` 提交。

## 在 Chrome / Edge 中验证

1. 打开 `chrome://extensions` 或 `edge://extensions`，开启开发者模式。
2. 选择“加载已解压的扩展程序”，指定本项目的 `extension/dist/chromium/`。
3. 打开一个普通 B 站 BV 视频。首次安装或重载扩展后，需要刷新已打开的视频页。
4. 点击扩展工具栏按钮打开 WatchSync 房间页，选择视频标签页并绑定。
5. 检查媒体、状态、进度和倍速；用本机控制按钮测试暂停、播放、±30 秒与倍速。自动播放受限时，在视频页提示中点击开始。
6. 在 B 站原生页面切 P、切清晰度、刷新或前进后退，观察绑定代数和事件记录。解除绑定或关闭房间页会释放监听。

房主可以用房间页按钮或 B 站原生播放器控制播放。观众在房间内自动跟随房主。

### 验证房间认证与播放同步

1. 在服务端 `allowed_origins` 中配置 Chrome 和 Edge 各自的扩展 Origin。两个浏览器的房间页使用同一个 Rust 房间服务 HTTPS 地址。
2. 在 Chrome 的“创建房间”入口绑定已就绪的 B 站播放器，然后创建房间。确认房间页显示“已入房 · 房主”，再点“复制邀请链接”并发给观众。
3. 在 Edge 的 WatchSync 房间页切换到“加入房间”，将链接粘贴到“房间码或邀请链接”并提交。也可以分别填写服务器地址和房间码。确认显示“已入房 · 观众”，然后绑定同一视频，或点击“打开房间视频并绑定”。浏览器拦截自动播放时，在视频页点击“点击开始播放”。
4. 在 Chrome 的房间页或 B 站播放器中暂停、继续、定位和调整倍速，观察 Edge 上的实际播放器。再测试短距离拖动和播放中加入。两个浏览器都应保持房间页打开。
5. 房主切 P 或换片后，观众在房间页点击“打开房间视频并绑定”确认跳转。待新播放器就绪后检查同步。观众退出后可以自由控制自己的播放器。
6. 房主点击“结束房间”，验证仍在线的观众收到房间关闭通知。交换 Chrome 和 Edge 的角色再试一次。

邀请链接采用 `https://watch.example.com/join#room=ABCDEFGHIJKLMNOP` 格式，只包含服务器地址和观众房间码。点开链接会显示加入说明。直接粘贴到新版扩展也可以使用，入房仍走原有接口。

### 验证断线恢复

1. 保持两个房间页打开，分别测试房主和观众短暂断网。检查掉线端暂停并显示重连状态。
2. 恢复网络。观众应按最新房间状态继续跟随。房主应对齐服务端冻结的位置并保持暂停，等房主点击播放后继续。
3. 断网期间可点“停止重连”。如果房间已关闭或服务端已重启，收到房间失效提示后需重新建房或加入新房间。

扩展只在当前房间页内保留重连所需的凭证，刷新或关闭房间页会结束这次会话。

## 自建服务连接探测

在房间页输入 HTTPS origin，例如 `https://watch.example.com`，点击“授权并检查连接”。扩展在用户点击连接检查、创建房间或加入房间时申请该 origin 的访问权限。连接检查访问 `GET /healthz` 并完成 `/v1/ws` 的 WSS 握手，随后关闭测试连接。通过创建或加入房间可单独验证服务端认证。

提供一个仅监听本地的测试端点，需要自行准备浏览器已信任、主机名匹配的 TLS 证书：

```powershell
npm --prefix extension run probe:https -- C:\certs\localhost.pem C:\certs\localhost-key.pem 9443
```

然后测试 `https://localhost:9443`。脚本位于 `extension/scripts/probe-server.mjs`，不是正式协调服务。也可以在受信任 HTTPS 反向代理之后使用该端点；上游同样使用 HTTPS。证书与私钥不应提交到仓库，不需要绕过浏览器证书警告。

工作区当前目录名为 `watch-async`，技术设计建议项目名为 `watch-sync`。保留当前目录名，后端包名为 `watch-sync-server`。
