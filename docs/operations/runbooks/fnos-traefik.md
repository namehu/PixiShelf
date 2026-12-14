---
status: current
scope: 飞牛 NAS 既有单文件 Compose 实例的 Traefik 图片入口、升级与回退
last-verified: 2026-12-14
sources:
  - scripts/update-production.sh
  - build/docker-compose.deploy.yml
  - build/docker-compose.imgproxy-user.yml
  - packages/pixishelf/proxy.ts
  - docs/security/access-control.md
  - docs/operations/deployment.md
---

# 飞牛 NAS：通过 Traefik 部署 PixiShelf

适用于由独立 Traefik 项目转发、PixiShelf 只使用一份 `docker-compose.yml` 的既有实例。**升级镜像不要用发布包的通用 Compose 覆盖 NAS 文件。** [通用模板](../../../build/docker-compose.deploy.yml)没有这套 Traefik 鉴权，默认发布宿主机 5431，网络、容器名和挂载也可能不同。

- **仓库**维护操作步骤、配置核对项和[升级脚本](../../../scripts/update-production.sh)。发布模板有变化时，逐项合并需要的差异。
- **NAS** 部署目录保留实际 `docker-compose.yml`、`.env` 和核对过的 `update-production.sh`。域名、宿主机路径、密钥和备份不入库。将实际配置与独立 Traefik 项目的配置一起纳入[受控备份](../backup-and-recovery.md#恢复目标与完整集合)，不要只在同一块盘留副本。

## 图片请求走哪条路

浏览器使用 `NEXT_PUBLIC_IMGPROXY_URL` 指向站点同源的 `/_image`。Traefik 在 HTTPS 入口按站点 Host 和 路径前缀 `/_image` 匹配图片路由（`websecure`、TLS、优先级 100），其余页面和 API 走 App。Traefik 经外部 Docker 网络 `web` 访问 App 的 5430 和 ImgProxy 的 5431；**ImgProxy 不配置宿主机 `ports`**。共享网络只能接入受信容器，详见[权限边界](../../security/access-control.md#服务网络和存储矩阵)。

下面只列出 `imgproxy.labels` 的中间件核对项，不是完整 Compose。`<App内部DNS>` 要换成 Traefik 在 `web` 上能唯一解析到本项目 App 的名称，不能照抄模板容器名，也不要绕回公网入口。

```yaml
traefik.http.routers.imageproxy.middlewares: pixishelf-image-auth,pixishelf-image-privacy,strip-image-prefix
traefik.http.middlewares.pixishelf-image-auth.forwardauth.address: http://<App内部DNS>:5430/api/auth/get-session
traefik.http.middlewares.pixishelf-image-auth.forwardauth.trustForwardHeader: 'false'
traefik.http.middlewares.pixishelf-image-auth.forwardauth.authRequestHeaders: Cookie
traefik.http.middlewares.pixishelf-image-privacy.headers.customrequestheaders.Cookie: ''
traefik.http.middlewares.pixishelf-image-privacy.headers.customrequestheaders.Authorization: ''
traefik.http.middlewares.pixishelf-image-privacy.headers.customresponseheaders.Cache-Control: private, no-store
traefik.http.middlewares.strip-image-prefix.stripprefix.prefixes: /_image
```

顺序是先用 Cookie 验证会话，再移除传给图片服务的凭据，最后去掉路径前缀。ImgProxy 的 `user` 直接写在实际服务中，取在 NAS 上验证过的非 root `UID:GID`；`/mnt/pixishelf/media` 和 `/mnt/pixishelf/derived-media` 均只读，`IMGPROXY_ALLOWED_SOURCES` 限定为 `local:///media/,local:///derived-media/`。仓库的[可选覆盖文件](../../../build/docker-compose.imgproxy-user.yml)只设置用户，不提供路由或鉴权。

## 日常升级 App 和 Worker

在 **NAS 原部署目录**执行，沿用原项目名和 profile。先做只读核对，若 `ps` 找不到原容器、挂载指向空目录，或实际调度器与服务列表不符，先查清差异，不要创建第二套项目。

```bash
docker compose --env-file ./.env -f ./docker-compose.yml config --quiet
docker compose --env-file ./.env -f ./docker-compose.yml config --services
docker compose --env-file ./.env -f ./docker-compose.yml ps -a
docker compose --env-file ./.env -f ./docker-compose.yml config --hash imgproxy
```

确认[专项升级门禁](./schema-and-capability-upgrades.md)不适用或已完成。按[标准发布](../deployment.md#标准发布)安排停写、[一致性检查点](../backup-and-recovery.md#建立一致性检查点)和调度恢复。未设置 `PIXISHELF_PRE_UPDATE_HOOK` 时脚本不会备份；需要人工验收后再恢复调度时，先手动停掉原本运行的 scheduler。

```bash
bash ./update-production.sh --compose-file ./docker-compose.yml --env-file ./.env
```

脚本只传一个 `-f`，不会自动合并额外覆盖文件，也不改写 Compose 或 `.env`。它拉取并重建 App 和 Worker，由 App 入口执行迁移，检查 Worker READY 和能力，并恢复脚本启动时识别到的运行中调度器。它不显式重建 ImgProxy，也**不验证图片鉴权**。升级后仍须做下列检查。

## 升级、换盘或重建后的验收

1. 核对 `ps`、ImgProxy 运行用户、双只读挂载和端口。`config --hash imgproxy` 应与运行容器的 `com.docker.compose.config-hash` 标签相符；宿主机不应监听 5431。哈希一致不能代替实际请求。
2. 在终端设置 `SITE_ORIGIN` 为真实 HTTPS 站点源（含非默认端口，不含末尾斜线）。以下两个匿名请求都应返回 **401**，再用已知真实图片路径匿名复测一次。不要跟随重定向或记录私有路径与 Cookie。

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' "${SITE_ORIGIN:?}/api/auth/get-session?entry=direct"
   curl -sS -o /dev/null -w '%{http_code}\n' "${SITE_ORIGIN:?}/_image/health?entry=direct"
   ```

3. 已登录浏览器打开 `/artworks/<id>?entry=direct`，禁用缓存复测曾失败页、正常页和派生封面，确认实际图片返回 200、能解码，响应含 `Cache-Control: private, no-store`。批量翻页观察 429。完成[运行验证](../deployment.md#运行验证与观察)后再恢复手动暂停的调度。

## 仅调整图片读取身份与回退

先按[读取身份排查](../deployment.md#imgproxy-读取身份)确认文件完整且确为拒读。受限保存实际 Compose、环境文件、原镜像 ID 和配置校验值。若尚未保护入口，先移除宿主机端口并配置鉴权，保持原用户，验收后单独保存此版本，再改 `user`。每阶段仅在核对原镜像未变化后执行：

```bash
docker compose --env-file ./.env -f ./docker-compose.yml config --quiet && \
  docker compose --env-file ./.env -f ./docker-compose.yml up -d --no-deps --pull never --force-recreate imgproxy
```

每次重建后重复验收。若新身份读取失败，恢复保留鉴权且未发布端口的上一版服务配置，再仅重建 ImgProxy。若匿名能读图，立即停用图片入口，核查路由优先级、中间件顺序、App DNS 和会话接口状态码，不能以重新开放 5431 作为回退。
