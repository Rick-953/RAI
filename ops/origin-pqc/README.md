# RAI 入站 HTTPS 与后量子握手

RAI 使用标准 TLS 1.3 混合密钥交换组 `X25519MLKEM768`，IANA 编号 `0x11ec`。正式站提供以下入口。访问 Cloudflare 域名时，浏览器和源站各自与 Cloudflare 建立 TLS 会话，Cloudflare 可以读取 HTTP 内容。

| 入口 | 客户端握手 | 源站握手及路由 |
| --- | --- | --- |
| `https://rai.rick.sarl:8443` | 仅接受 `X25519MLKEM768` | 直接进入 RAI 正式站 |
| `https://rai.000339.xyz:8443` | Cloudflare 根据客户端能力选组 | 同一端口回源，仅接受 `X25519MLKEM768`，直接提供正式站及 `/beta/` |
| `https://rai.rick.sarl` | 支持混合组，保留传统 TLS 客户端 | 直接进入 RAI 正式站 |
| `https://rai.000339.xyz` | Cloudflare 根据客户端能力选组 | 共享 443 上的 RAI 虚拟主机检查实际 TLS 版本、组和 SNI。`/` 重定向至直连域名，`/beta/` 代理至 beta |

对经 Cloudflare 访问的 API 客户端，可在实际业务请求的 TLS 配置中只提供 TLS 1.3 和 `X25519MLKEM768`，并保持主机名与证书链验证。普通浏览器由自身 TLS 实现决定可用组。强制传统组的客户端仍能与 Cloudflare 建立连接。要求中间节点也无法解密 HTTP 内容时，需使用端到端 TLS，例如为该域名配置 Spectrum TCP TLS Passthrough，并在源站终结握手。[Cloudflare 的两段 TLS](https://developers.cloudflare.com/use-cases/solutions/protect-traffic-post-quantum-encryption/) · [Spectrum 配置](https://developers.cloudflare.com/spectrum/reference/configuration-options/)

## 验证两条公网路径

在可直接访问两个域名的机器上，使用支持 OpenSSL 3.5 的 Node.js。探针校验证书，每次新建一个只提供混合组的连接，发送带随机数的匿名 `HEAD`。源站回显随机数、实际协商组和本地监听端口。Cloudflare 路径还需要响应携带 Ray ID。响应禁止缓存。通过的结果对应这一次请求。

```sh
node ops/origin-pqc/verify-route.js --direct https://rai.rick.sarl:8443
node ops/origin-pqc/verify-route.js --cloudflare https://rai.000339.xyz:8443
```

配置了边缘端口映射时，在命令末尾指定预期源站端口。需要核对账户侧记录时，可用相同 Ray ID 查找 `ClientTLSKeyExchangeGroup` 和 `OriginTLSKeyExchangeGroup`。严格握手另用以下探针验证，IP 替换成部署地址。它分别尝试仅混合组、仅 X25519、仅 P-256 和 TLS 1.2，检查证书，并区分 TLS 告警、证书错误、断连及超时。

```sh
node ops/origin-pqc/verify-strict.js --ip 192.0.2.1 --port 8443 --hostname rai.example.com
npm run test:inbound-tls
python3 ops/origin-pqc/test-nginx.py
```

Nginx 环回测试需要 Linux、Nginx、Node 和 OpenSSL 3.5 命令行，可用 `NGINX_BIN`、`NODE_BIN`、`OPENSSL_BIN` 指定路径。测试使用临时证书和环回端口，覆盖共享监听、严格监听及两段独立的 TLS。两跳测试还刻意让测试代理的上游仅使用 X25519，确认验证能识别降级。

## 配置 RAI 入口

1. 将 `hybrid-preferred.conf`、`hybrid-required.conf` 和 `transport-check.conf` 安装到 `/etc/nginx/snippets/`，给对应文件名加上 `rai-pqc-` 前缀。首个配置使用 OpenSSL 3.5 的 `/` 分隔组优先级，允许为支持混合组但先提供传统 key share 的客户端请求新的 key share。把所需配置包含在站点 HTTPS `server` 中，替换已有的重复 TLS 指令。
2. 为严格握手使用独立的监听端口或地址。共享端口先使用默认虚拟主机的 TLS 上下文，其他虚拟主机的 HTTP `421` 在握手之后才生效。`strict-sites.conf` 配置 8443 默认握手拒绝和两个独立证书的 RAI 站点，关闭 TLS 会话恢复和 0-RTT。按实际部署设置域名、证书路径和防火墙。Cloudflare HTTPS 代理支持 8443。[支持的端口](https://developers.cloudflare.com/fundamentals/reference/network-ports/)
3. 将已有正式站的应用 `location`、下载规则及日志放在 `rai-pqc-formal-routes.conf` 中，供现有站点和两个新入口共同引用。保留 SSE、上传、WebSocket、更新和 beta 的原始路由。向应用转发的 `Host` 和 `X-Forwarded-Host` 使用 `$rai_public_authority`，下载与访问日志继续遵守现有配置。将两个精确的 HTTPS 8443 Origin 加入正式站和 beta 的 `CORS_ORIGINS`，加载配置后检查浏览器预检和匿名鉴权接口。
4. 在 Cloudflare 账户设置中选择 Full (strict) 校验回源证书；其区域级后量子合规选项也会影响同区域其他源站与 Workers 的出站连接。按域名验证实际请求并核对源站日志。回源组和 TLS 版本只能证明密钥交换，证书校验模式需在账户侧独立核实。[Cloudflare 回源配置](https://developers.cloudflare.com/ssl/origin-configuration/automatic-key-exchange/)
5. 保留现有站点配置及运行时配置的受限备份。启用前执行 `nginx -t`，平滑 reload 后检查直连、Cloudflare、正式和 beta 健康、跨域预检与原有兼容入口。恢复时先撤下新增监听和对应的防火墙规则，再恢复原站点引用、应用允许的 Origin 和 TLS 配置，校验并重新加载。

## 验证兼容入口

使用 RAI 发布版 Node 运行下面的探针，替换地址和域名。可以在同一次调用中检查共享监听的多个站点。

```sh
node ops/origin-pqc/verify-direct.js 192.0.2.1 443 rai.example.com api.example.com
```

探针向每个站点发送两次不含凭据的 `HEAD /`。一次只提供 TLS 1.3 混合组，一次只提供 TLS 1.2 和 P-256，并核对主机名、证书指纹和 HTTP 状态。与变更前基线比较时，应保留各站点原有的重定向、认证或 404 状态。验证默认选组时，在客户端用 OpenSSL 3.5 运行 `openssl s_client -brief -connect IP:443 -servername HOST -verify_hostname HOST -verify_return_error`，观察实际协商的组。还应单独验证应用健康和公网 DNS。

## 共享 Nginx 的部署与回退

正式机沿用发行版 Nginx。为该服务单独加载经校验的 OpenSSL 3.5 LTS 共享库，系统的其他服务继续使用发行版库。版本和目录都应明确指定。例如 3.5.9 的目录为 `/opt/rai/runtime/openssl-3.5.9/lib`。此目录和上级目录须由 root 管理。采用独立运行库后，维护者也需跟踪 OpenSSL LTS 的安全更新。

1. 校验上游发布归档的 SHA-256，在与主机 ABI 兼容的环境中构建。在私有库路径下运行 `nginx -t`。用完整虚拟主机配置启动仅绑定环回测试端口的候选实例，逐站比较证书、HTTP 状态和应用健康。检查候选实例的传统与混合握手。
2. 将同一 `LD_LIBRARY_PATH` 配置在 nginx.service 的 systemd drop-in 和 Nginx 主配置顶层的 `env LD_LIBRARY_PATH=...;`。前者用于冷启动，后者让热升级时的新进程继承该环境。在相同 systemd 配置下先预演主进程交接。
   命令行和 Certbot 部署钩子也要加载同一版本。部署中的 `nginx-with-runtime` 安装在 `/usr/local/sbin/nginx`，续期钩子通过这个绝对路径校验配置，再用 `systemctl reload nginx` 加载证书。升级运行库时同步更新这三个位置并执行续期部署钩子。
3. 通过 `nginx -t` 后平滑 reload，在旧 master 上执行 Nginx 的 USR2 热升级。确认新 master 加载了预期库，再用 WINCH 让旧 worker 完成已有连接。核对所有虚拟主机后，让旧 master 正常退出，确认 systemd 跟踪新 master。随后从另一台机器通过公网 IP 和原 SNI 复验。
4. 如候选实例或新 master 不符合基线，保留旧 master，恢复原环境配置并重新启用旧 worker，再退出新 master。已完成交接后需要回退时，按相同流程反向预演和交接。只有在原 master 已退出、进程映射已核对后，才能回收不再使用的运行库。

[Nginx 热升级与回退](https://nginx.org/en/docs/control.html#upgrade) · [OpenSSL LTS 发布页](https://openssl-library.org/source/)
