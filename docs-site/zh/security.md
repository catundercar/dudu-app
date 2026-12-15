# 安全

远程网关（桌面端内置，以及 `dudu-daemon serve`）让已配对的手机和浏览器操作你机器上的 `hc` 会话和台账。请把它当作这台机器的遥控器来对待。

## 网络模型

- **明文 HTTP。** 网关只提供 HTTP 和 WebSocket，不处理 TLS。
- **默认只监听回环地址。** 除非你选了别的监听地址（`--host`，或应用中的 **监听网卡 / Bind Address**），它只绑定 `127.0.0.1:7341`。非默认的监听地址会被保存并沿用。
- **对外开放。** 要让其他设备访问，优先使用 **Tailscale** 或 **WireGuard** 这类私有网络，或者把网关放在 **HTTPS 隧道或反向代理**（例如 Cloudflare Tunnel）后面，并设置公网地址（`--public-origin`，或 **公网 / 隧道地址**）。不要在不受信任或共享的网络上绑定 `0.0.0.0`。
- **本机所有者。** 只有当请求来自回环地址、`Host` 头是回环主机、且不带 `X-Forwarded-For`、`Forwarded`、`CF-Connecting-IP`、`X-Real-IP` 或 `Via` 中的任何一个时，才被视为本机所有者（不需要令牌）。同一台机器上的反向代理必须转发其中一个头（或公网的 `Host`），这样经过代理的请求才不会被当作本机请求。

没有令牌时，只能访问健康检查（`/api/v1/health`）、配对接口（`/api/v1/pair`）和静态网页界面。

## 配对与设备令牌

- 设备用一次性的 **8 位配对码** 配对，**5 分钟**后过期。配对码只以 SHA-256 哈希保存，并以恒定时间比较。
- **防暴力破解锁定：** 一个配对码错误 5 次即作废；15 分钟内失败 10 次，所有配对锁定 15 分钟。
- 配对成功后会为该设备生成一个随机的 256 位**持有者令牌**（bearer token）。主机只保存它的 SHA-256 哈希。远程请求必须携带它（`Authorization: Bearer <token>`，WebSocket 连接上也需带令牌）。
- 在应用中（**已连接客户端** → **吊销**，带二次确认）或用 `dudu-daemon devices ls` / `dudu-daemon devices revoke <id>` 查看和吊销设备。被吊销的令牌会立即被拒绝。
- 在已配对的客户端移除主机时会先二次确认，并调用 `POST /api/v1/unpair` 自动吊销该设备在主机端的令牌；如果移除时主机离线，请在主机恢复后手动吊销。

## 凭据与审批

- 涉及凭据访问的审批只能在桌面端或本地终端批准。通过网关（在手机上）只能拒绝、不能批准，网关也会拒绝 `pm secret` 命令。
- 推送设置在应用中和 `dudu-daemon push status` 里都以遮盖形式显示（`https://api.day.app/***`）。

## 手机端的明文设置

由于网关在局域网和 Tailscale 地址上使用明文 HTTP，手机应用允许明文流量：

- iOS：`src-tauri/gen/apple/dudu-app_iOS/Info.plist` 中的 `NSAllowsArbitraryLoads` 和 `NSAllowsLocalNetworking`。
- Android：`src-tauri/gen/android` 中的 `usesCleartextTraffic` 和 `cleartextTrafficPermitted="true"`。

这些设置并不限于私有地址段。如果你只通过 HTTPS 访问网关，可以在自己的构建中收紧它们。

## 代码签名

macOS 版 dudu 和 macOS 版 `dudu-daemon` 用 Apple Developer ID 签名，并经过苹果公证。Windows 安装包目前还没有代码签名。请只从[下载页](https://getdudu.app/zh/download/)或 [GitHub Releases](https://github.com/catundercar/dudu-app/releases) 下载，并[核对校验和](./install#核对下载文件)。

## 报告漏洞

请通过 **GitHub Security Advisories** 私下报告漏洞（仓库 [Security 标签页](https://github.com/catundercar/dudu-app/security)上的「Report a vulnerability」）。不要为安全问题开公开 issue。
