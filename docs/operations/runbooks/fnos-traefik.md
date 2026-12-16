---
status: current
scope: 飞牛 NAS 既有单文件 Compose 实例的 Traefik 图片入口、升级与回退
last-verified: 2026-12-15
sources:
  - build/media-auth/server.mjs
  - build/pixishelf-media.yml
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

适用于已有同源 HTTPS `/_image` 路由、Traefik 3.3.3 且启用了目录型 file provider 的实例。自 v0.56.16 起可以把逐图调用 `/api/auth/get-session` 的旧中间件换成短期签名 Cookie 网关。**只升级镜像不会切换路由。** 不改数据库、文件权限或媒体挂载。先受限保存原 Compose、Traefik 配置、环境文件、镜像 ID 和校验值；本次回退单位是图片路由与网关，不是数据卷。

`NEXT_PUBLIC_IMGPROXY_URL` 指向同源 `/_image`。浏览器先查私有缓存，未命中才到 Traefik。网关在首次取图或票据失效时向 App 验证会话，随后本地验签。授权与缓存期限、注销及撤权限制见[权限边界](../../security/access-control.md#服务网络和存储矩阵)。不适合在不允许落盘私图的共享浏览器上启用。

### 首次切换

1. 先保留原有受保护的图片路由，按下节升级 App、Worker。将以下服务合并到 NAS 的 `services`，**镜像与 App 完全一致**，`app` 要在网关所连网络上唯一可解析（共享 `web` 上用本项目唯一 App 容器名替换）。`pixishelf-media-auth` 在 `web` 也必须唯一。网关单副本、不发布端口、不加载 App 的 `.env`、不挂媒体、不运行迁移。

   ```yaml
   media-auth:
     image: docker.io/dockernamehu/pixishelf:${IMAGE_TAG:-latest}
     entrypoint: ['node', '/app/media-auth.mjs']
     environment:
       MEDIA_AUTH_APP_ORIGIN: http://app:5430
     networks:
       web:
         aliases: [pixishelf-media-auth]
     labels:
       traefik.enable: 'false'
     healthcheck:
       test: ['CMD', 'curl', '-fsSI', 'http://127.0.0.1:5432/healthz']
       interval: 10s
       timeout: 3s
       retries: 3
     restart: unless-stopped
     logging:
       driver: json-file
       options: { max-size: '10m', max-file: '5' }
   ```

2. 确认 `web` 是既有外部网络。首次添加网关、App 已升级时，执行 `docker compose --env-file ./.env -f ./docker-compose.yml up -d --no-deps --pull never --wait media-auth`。把同版本 Release 中的 [pixishelf-media.yml](../../../build/pixishelf-media.yml) 放进 Traefik 已监听的动态配置目录（**不是** Compose 文件）。确认 `pixishelf-media@file` 加载无误；若改网关 DNS，同步改文件的两处地址。探活只用 `HEAD /healthz`，鉴权只用 `GET /verify`。
3. 保留 `imgproxy` 的 HTTPS Host、``PathPrefix(`/_image/`)``、优先级 100、TLS、`websecure`、`web` 网络与内部 5431 服务。移除旧图片中间件定义，把 `traefik.http.routers.imageproxy.middlewares` **替换**为 `pixishelf-media@file`。勿叠加旧的 `get-session`、`no-store` 或第二次前缀剥离。保持无宿主机 `ports`，原始与派生挂载只读，来源限定 `local:///media/,local:///derived-media/`，保留已验证的非 root `user`。
4. 核对 `config --quiet` 和变更范围，按文末命令仅重建 ImgProxy 并立即验收。新链顺序为验签、错误捕获、剥离凭据并设置私有缓存、移除前缀。不要把错误捕获移到缓存头之后，否则上游错误也会缓存。

出现异常先停用图片路由，恢复原有受保护中间件和 `private, no-store`，仅重建 ImgProxy；确认匿名 401、登录 200 后再停网关并移除新动态文件。旧链仍有批量限流风险；回退无法抹掉浏览器已保存的内容，必要时清除站点缓存。不得恢复公开端口。

## 日常升级 App、可选网关和 Worker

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

先确认 NAS 上的脚本已同步（`bash ./update-production.sh --help` 包含 `media-auth`）；只拉取新镜像不会替换宿主机脚本。已按上节部署网关后，日常升级只需上面一条更新命令。脚本按[部署基线](../deployment.md#标准发布)检查网关健康和镜像一致性，不需要再单独启动网关。新进程首次取图会重新检查会话。

脚本只传一个 `-f`，不会合并额外覆盖文件、改写 Compose、`.env` 或 Traefik 配置，也不显式重建 ImgProxy。网关健康不等于图片鉴权通过，升级后仍须做下列检查。

## 升级、换盘或重建后的验收

1. 核对 `ps`、网关健康、ImgProxy 运行用户、双只读挂载和端口。`config --hash imgproxy` 应与运行容器的 `com.docker.compose.config-hash` 标签相符；不发布网关、ImgProxy 的端口。哈希一致不能代替实际请求。
2. 设置 `SITE_ORIGIN` 为实际 HTTPS 站点源（含非默认端口，不含末尾斜线）。以下匿名请求都要返回 **401**，再用真实图片路径匿名复测。不要跟随重定向或记录私有路径与 Cookie。

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' "${SITE_ORIGIN:?}/api/internal/media-session?entry=direct"
   curl -sS -o /dev/null -w '%{http_code}\n' "${SITE_ORIGIN:?}/_image/health?entry=direct"
   ```

3. 新浏览器会话登录，打开 `/artworks/<id>?entry=direct`，检查首个成功响应签发媒体 Cookie；禁用缓存连续加载至少 250 张图，检查原图和派生图正常解码、无 429、有效期内不逐图查 App。启用缓存往回滚，确认同一 URL 和 Cookie 下有本地缓存命中。未命中时检查 `Cache-Control: private, max-age=3600` 和 `Vary` 含 `Cookie`；错误不能带一小时缓存。5 分钟后请求新图应自动续签。
4. 退出后确认媒体 Cookie 清除、同一图片新请求 401；不同账户不能复用旧票据。若匿名可读立即停用入口。完成[运行验证](../deployment.md#运行验证与观察)后再恢复手动暂停的调度。

## 仅调整图片读取身份与回退

先按[读取身份排查](../deployment.md#imgproxy-读取身份)确认文件完整且确为拒读。受限保存实际 Compose、环境文件、原镜像 ID 和配置校验值。若尚未保护入口，先移除宿主机端口并配置鉴权，保持原用户，验收后单独保存此版本，再改 `user`。每阶段仅在核对原镜像未变化后执行：

```bash
docker compose --env-file ./.env -f ./docker-compose.yml config --quiet && \
  docker compose --env-file ./.env -f ./docker-compose.yml up -d --no-deps --pull never --force-recreate imgproxy
```

每次重建后重复验收。若新身份读取失败，恢复保留鉴权且未发布端口的上一版服务配置，再仅重建 ImgProxy。若匿名能读图，立即停用图片入口，核查路由优先级、中间件顺序、App DNS 和会话接口状态码，不能以重新开放 5431 作为回退。
