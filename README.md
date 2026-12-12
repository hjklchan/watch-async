# WatchSync

多人同步观看 B 站桌面 BV 视频：Rust 房间协调服务 + TypeScript 浏览器扩展。

当前已实现 Chromium 本机验证扩展、v1 协议和可独立运行的 Rust 房间服务。扩展尚未接入房间服务，因此目前还不能通过插件进行多人同步观看。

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

当前扩展界面仍是 P0 验证版，不会创建房间、同步另一台设备或保存房主凭证；这些将在 P3 接入已实现的服务端。房间页的操作会直接影响选中的本机播放器。

## 自建服务连接探测

在房间页输入 HTTPS origin，例如 `https://watch.example.com`，点击“授权并检查连接”。扩展只在此次点击后申请该 origin 的访问权限，检查 `GET /healthz` 和 `/v1/ws` 的 WSS 握手，随后关闭测试连接。成功仅代表网络入口可达，不代表房间认证或同步已完成。

提供一个仅监听本地的测试端点，需要自行准备浏览器已信任、主机名匹配的 TLS 证书：

```powershell
npm --prefix extension run probe:https -- C:\certs\localhost.pem C:\certs\localhost-key.pem 9443
```

然后测试 `https://localhost:9443`。脚本位于 `extension/scripts/probe-server.mjs`，不是正式协调服务。也可以在受信任 HTTPS 反向代理之后使用该端点；上游同样使用 HTTPS。证书与私钥不应提交到仓库，不需要绕过浏览器证书警告。

工作区当前目录名为 `watch-async`，技术设计建议项目名为 `watch-sync`。保留当前目录名，后端包名为 `watch-sync-server`。
