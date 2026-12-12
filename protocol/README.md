# WatchSync 协议 v1

状态：P1/P2 基线实现。Rust 与 TypeScript 使用 [共享样例](examples/contract.json) 做契约测试。样例中的房间码和 token 为固定测试数据，不是可用凭证。规范变更须同时修改两端类型、样例和测试。

## HTTP 接口与连接来源

| 接口 | 输入 | 成功结果 |
|---|---|---|
| `GET /healthz` | 无 | 200，`status/service/protocolVersion` |
| `GET /metrics` | 无 | 200，Prometheus 文本，无房间码/凭证/IP 标签 |
| `POST /v1/rooms` | `{media, positionSec}` | 201，`{v:1, roomCode, hostToken}`，`Cache-Control: no-store` |
| `GET /v1/ws` | WebSocket 升级，无查询参数 | 首个应用帧提交 `hello`，随后 `welcome` 或错误 |

所有 WebSocket JSON 帧包含 `v:1` 与 `type`；文本帧，默认上限 8192 字节。HTTP 创建请求沿用相同大小限制。二进制帧不受支持。字段名采用 camelCase；枚举值采用 snake_case。客户端额外字段、缺失字段及未知消息类型被拒；接收服务端消息时可以忽略未知的附加字段，但不得忽略未知版本、消息类型或非法状态。

建房与 WebSocket 升级请求有 `Origin` 时必须与 `allowed_origins` 中的完整 origin 匹配，不支持通配符。无 Origin 的命令行工具可访问接口，因此 Origin 不能替代房主身份认证。默认空列表拒绝浏览器 Origin；Chrome/Edge 的来源需要逐个配置。不会发送 B 站 Cookie，HTTP 创建响应不包含视频流。

IP 限制默认取 TCP 对端地址。仅当对端在 `trusted_proxy_ips` 中时才读取 `X-Forwarded-For`，且要求代理覆盖为一个 IP；多值、逗号链和非法值返回 `invalid_proxy_header`。当前不支持多级代理链解析。

## 身份与入房

`hello`：`{v:1,type:"hello",roomCode,hostToken?}`。房间码为 16 位 Base32，展示时可分组；接收时去除连字符和首尾空白并转成大写。房主 token 为 32 字节随机值的 Base64URL 无填充表示，共 43 字符；与房间码独立生成，服务端只存 SHA-256 摘要并恒定时间比较摘要。

- 不提供 token：观众；提供正确 token：房主；错误 token：拒绝连接，不降级为观众。
- 角色由当前连接认证结果决定，不接受客户端自报角色。房主身份不放入网页内容脚本或 URL。
- 首个应用文本帧必须是 hello，默认 5 秒内完成；RFC WebSocket Ping 可在此之前收到并响应，但不延长认证期限。
- 认证成功返回 `welcome`：`role`、房主专有的 `hostSessionId` 和完整 `snapshot`。观众不返回会话 ID。
- 房间任务内连续完成注册与订阅，welcome 读取最新快照；后续版本不会因加入瞬间丢失。
- 同一 token 的新会话撤销旧会话写权并通知旧连接 `session_replaced`。新会话将当前位置冻结，welcome 为暂停状态，先对齐再由房主主动继续；旧连接的延迟 leave 不会影响新会话。

进程重启或关房后旧房间码失效，不自动恢复。首版不转让房主，也不持久化房间。

## 媒体与数值约束

媒体为 `{site:"bilibili",bvid:"BV"+10位ASCII字母数字,part}`，`part` 为 1–10000 的整数。规范 URL 仅由经过校验的媒体标识构造；当前扩展只支持标准 `/video/BV...` 路径。

播放位置必须为有限数值，范围 0–604800 秒（7 天）。倍速集合为 `0.5/0.75/1/1.25/1.5/1.75/2`。采样时刻必须有限；ID 为 1–64 个可见 ASCII 字节。版本、代数、序号与毫秒时刻在浏览器侧必须为安全整数，`mediaEpoch` 从 1 开始。

浏览器还需检查媒体就绪、时长、可定位区间及观看权限；服务端不能证明视频存在、内容一致或成员有播放权限。

## 消息表

| type | 方向 | 字段与行为 |
|---|---|---|
| `clock.ping` | 客户端 → 服务端 | `id,t0`，t0 为房间页本地单调毫秒 |
| `clock.pong` | 服务端 → 客户端 | 回传 `id,t0`，增加服务接收 `t1`、发送 `t2` 单调毫秒 |
| `heartbeat.ping` | 任意方向 | `id`；对端回复同 ID 的 `heartbeat.pong` |
| `heartbeat.pong` | 任意方向 | `id`；无房间状态改变 |
| `host.set` | 当前房主 → 服务端 | `cmdId,mediaEpoch,mode,positionSec,rate,sampledServerMs,cause` |
| `host.media` | 当前房主 → 服务端 | `cmdId,mediaEpoch,media,positionSec`；媒体代数递增，暂停在指定位置，保留倍速 |
| `host.close` | 当前房主 → 服务端 | `cmdId`；结束房间 |
| `command.result` | 服务端 → 房主 | `cmdId,rev,mediaEpoch`，确认 set/media 成功提交，不代表所有播放器已应用 |
| `room.state` | 服务端 → 全体成员 | 顶层携带完整快照字段，不是增量补丁 |
| `room.closed` | 服务端 → 全体成员 | `reason`；主动关房时仅请求房主额外收到原 `cmdId`，该帧就是关房命令结果 |
| `error` | 服务端 → 请求者 | `code,message,retryable,cmdId?`；错误详情不回显原始帧或凭证 |

`mode`：playing、paused、buffering、ended；仅 playing 推进时间轴。`host.set.cause`：play、pause、seek、rate、buffering、resume、calibration、ended。

完整快照字段：`rev,mediaEpoch,media,mode,positionSec,rate,anchorServerMs,hostOnline,cause`。服务端额外原因：initial、host_online、host_offline、media。

`rev` 创建时为 0，房主认证/替换、有效 set/media、当前房主失联冻结各增加一次；普通观众进出、心跳、校时、重复命令不改变版本。`mediaEpoch` 仅成功 media 命令递增。每条连接顺序提交命令；客户端按 rev 忽略重复/过期快照，媒体代数变化时取消旧媒体的全部异步操作。

## 时间轴、校时与去重

服务端使用从进程启动起的单调毫秒，客户端校时使用同一个房间页的 `performance.now()`：

```text
offset = ((t1 - t0) + (t2 - t3)) / 2
rtt = (t3 - t0) - (t2 - t1)
target = positionSec + max(0, serverNow - anchorServerMs) * rate / 1000  # playing
target = positionSec                                                   # 其他模式
```

房主先将本地采样时刻转换为服务端时刻。样本在接收时刻前 5000ms 至后 250ms 范围内时使用；未来的小偏差夹到接收时刻，超出范围回退到接收时刻。广播 anchor 可以早于当前时刻，因此接收端必须外推。冻结则在检测时计算当前位置，并将 anchor 更新为检测时刻。

跨页面不能直接混合两个页面的 `performance.now()`；以 `timeOrigin + now` 传递采样时刻，再减去接收页的 timeOrigin，并保留消息在途耗时。P3 将完成校时采样选择、唤醒重校准和内容脚本目标推算。

每个房主会话缓存最近 128 个命令结果，有效期 120 秒；重连建立新缓存。相同 cmdId/相同负载返回相同结果，不新增版本；相同 ID/不同负载返回 `cmd_id_conflict`。旧媒体命令返回 `stale_media`。错误结果也可缓存；客户端重连后丢弃旧待发操作，以快照恢复，不能依赖缓存永久防止重放。

## 存活、回收与背压

- 服务端每 15 秒发应用心跳并响应客户端心跳。认证后收到符合版本/消息结构的应用帧更新 last-seen；客户端必须回应应用心跳，RFC Pong 不替代它。
- 连续 45 秒没有有效应用消息则判为失联；明确连接关闭则立即报告房间任务。房主失联时冻结并保留重连资格 120 秒，逾时 `host_timeout`。
- 建房后 120 秒没有房主认证则 `host_never_connected`，观众先入房不能延长此时间。
- 观众断开不改变房间时间轴。主动关闭原因为 `host_closed`；服务退出为 `server_shutdown`。关闭后清理房间表与任务。
- 房间输入队列默认 256；完整快照用 watch 最新值合并；命令结果队列默认 32。控制队列拥塞则明确终止该成员为 `slow_client`；独立的终止槽确保关房/替换通知不会被状态覆盖。
- 房间结束、会话替换或连接失败时，尚未发送的普通结果可能由终止结果替代；网络已失效时不能保证终止帧送达，客户端须按断线恢复规则取最新快照。
- 默认每房 10 人、全服务 4096 连接、每 IP 32 连接、每 IP 每分钟建房 10 次、最多 1024 房及 8192 个 IP 限流条目。每条连接限制 120 帧/秒；写超时默认 5 秒。限制可通过配置修改，消息频率上限为当前实现的固定值。

## 错误处理约定

| 类别 | code / reason | 客户端处理 |
|---|---|---|
| 房间终止 | room_not_found，room.closed 的所有 reason | 停止重试，提示重新建房/加入 |
| 身份/协议 | invalid_host_token、version_mismatch、session_replaced、origin_rejected | 修正凭证/版本/配置，不自动重放命令 |
| 命令错误 | forbidden、stale_media、invalid_state、invalid_media、invalid_command、cmd_id_conflict | 不改变权威状态；显示错误并重新取当前快照 |
| 暂时失败 | room_full、server_busy、slow_client、rate_limited、connection_timeout、capacity | 可按 retryable 及重连退避策略处理 |
| 输入/握手 | invalid_request、invalid_message、hello_required、hello_timeout、already_authenticated、invalid_proxy_header | 修正输入或握手顺序；认证前错误及协议版本错误后连接关闭 |

HTTP 错误采用同样的 v/type=error 结构。401 不用于观众权限区分；WebSocket 权限错误由协议帧表达。未认证错误、协议版本不符及终止错误后关闭连接；普通房主命令错误保留连接。

## 指标边界

`watch_sync_state_send_latency_seconds` 从房间任务发布本次快照到某会话完成 WebSocket send，包含排队与服务端写入时间；不包含浏览器收到或播放器应用的时间。合并快照只记录实际发送的版本。当前没有同步误差指标，也没有公网容量结论。
