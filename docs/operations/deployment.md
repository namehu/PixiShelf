---
status: current
scope: 单实例 Compose 拓扑、标准升级、运行验证与故障分流
last-verified: 2026-10-22
sources:
  - build/docker-compose.dev.yml
  - build/docker-compose.deploy.yml
  - build/docker-compose.imgproxy-user.yml
  - build/entrypoint.sh
  - scripts/update-production.sh
  - packages/pixishelf-worker/src/production-capabilities.ts
---

# 部署基线

本文是当前部署操作入口；`current` 表示已核对仓库配置，不表示某个生产实例已升级。首次跨越历史迁移边界时，先读[专项升级门禁](./runbooks/schema-and-capability-upgrades.md)，不能直接执行日常升级脚本。

> **飞牛 NAS + Traefik**：请先看[单文件部署与图片鉴权手册](./runbooks/fnos-traefik.md)。下表和命令使用仓库通用模板，不要用它覆盖 NAS 的实际 Compose。

## 当前拓扑与配置

支持单机 Docker Compose，生产使用预构建 App/Worker 镜像，本地开发使用宿主机 Next.js 加容器依赖。尚不承诺多副本 App、并行 Worker 或多租户部署。

| 服务        | 职责与权限                                                                                  | 默认端口         |
| ----------- | ------------------------------------------------------------------------------------------- | ---------------- |
| `app`       | Next.js 页面/API、认证和任务控制；数据库读写、原媒体默认只读、派生媒体读写、Pixiv data 只读 | 宿主机 5430      |
| `worker`    | 唯一后台消费者；数据库及三个媒体根读写；解析、归档下载、发布/维护三个 lane，各自串行        | 3011，仅容器网络 |
| `postgres`  | 领域数据、认证、队列、租约、migration 历史                                                  | 宿主机 5432      |
| `imgproxy`  | 只读原媒体/派生媒体并生成图片响应；当前 URL 未签名                                          | 宿主机 5431      |
| `scheduler` | 使用独立 Token 调用 App tick；不直接访问数据库                                              | 无宿主机端口     |

生产 Compose 包含 scheduler；实际实例是否启用应以 `config --services` 和 `ps` 为准。本地开发通过 `scheduled` profile 启用它。

![部署与信任边界](../diagrams/operations/deployment-trust-boundaries.svg)

[图源](../diagrams/operations/deployment-trust-boundaries.mmd)。图按当前 Compose 挂载与端口绘制；ImgProxy 是独立访问边界，不经过 App 会话校验。签名、认证与反向代理要求见[权限边界](../security/access-control.md)。

<a id="环境文件边界"></a>

| 配置来源                        | 用途                                          |
| ------------------------------- | --------------------------------------------- |
| `packages/pixishelf/.env.local` | 宿主机 Next.js；数据库通常为 `127.0.0.1:5432` |
| `build/.env`                    | Compose；容器数据库地址覆盖为 `postgres:5432` |
| `build/.env.example`            | 变量、默认值和路径模板；不是生产秘密备份      |

需要保存 EH 登录态时，为 Web 和 Worker 配置相同的独立密钥 `EH_COOKIE_ENCRYPTION_KEY`（例如在部署主机用 `openssl rand -base64 32` 生成并存入受限环境文件），随后在系统设置保存 EH Cookie。未配置 Cookie 仍可尝试匿名下载原图，由原站实际响应决定是否需要登录。将密钥随配置纳入受控备份。更换后需要在管理页重新录入 Cookie。升级前暂停写入，保存数据库和媒体的同一恢复点；运行工作区 Prisma generate/deploy，使用配套 App/Worker 并核对解析、下载、发布、核验与退休能力后恢复调度。真实源站端到端验收单独进行，详见[EH 归档画质](../features/archive-quality.md)。

发布前核对数据库凭据、三个持久化媒体挂载、Better Auth URL/Secret/Trusted Origins、两枚独立服务 Token、HTTPS 和可信反向代理。`INIT_ADMIN_*` 与 `JWT_SECRET` 不负责当前账户初始化或浏览器会话。首次账户通过 `/login` 创建。

`ARCHIVE_HTTPS_PROXY` 的出站范围与优先级见[网络边界](../security/access-control.md#服务网络和存储矩阵)。Compose 环境变更须重建对应容器；本地 App 环境变更须重启本地进程。归档媒体并发保存于数据库 Setting，不增加环境变量。扫描和探测参数以模板及对应功能规格为准。

2026-11-01 局部核验：两份 Compose 对整个 Worker 及子进程默认设置 `WORKER_CPU_LIMIT=1.0`、`WORKER_MEMORY_LIMIT=2g`；`mem_limit` 与 `memswap_limit` 共用内存配置，禁止该容器使用 swap。三个执行通道共享预算，串行任务不代表资源有界；任务可能因超预算失败，增加预算前须核对主机余量。容器限制不覆盖宿主机 NFS/FUSE 服务，也不能保证硬件或远程存储稳定。

已有 NAS 实例必须同步实际 Compose 的 `worker` 服务资源配置。仅拉取新镜像或重启旧容器不会更新 Compose；单独添加环境变量也不会给旧 Compose 自动增加限制。临时 `docker update` 只保留于现有容器，重建时以 Compose 为准。更新后通过 inspect 核对 `HostConfig.NanoCpus`、`Memory` 和 `MemorySwap`，并观察实际任务与主机资源；这不替代下文的备份和就绪检查。

Worker 自检失败消息包含检查耗时、超时配置、子进程退出码、终止信号和 `killed`，供日志及 Worker 状态共同保留。`killed=true` 本身不能证明 OOM；应结合信号、耗时、容器状态和主机日志判断，不能仅延长自检超时来掩盖资源或存储故障。

反向代理须允许 `/api/jobs/events` 长连接、禁用响应缓冲/转换并放行心跳。开发启动只遵循根 [README](../../README.md#本地开发)，不要从仓库根运行 `pnpm dev`。

归档下载通道版本还必须确认旧 Worker 的操作系统进程已经退出，才能启动新 Worker；旧执行器会覆盖共享文件，不允许混跑。先执行 enum 与结构两条 migration，再核验三通道 READY 和包含 ARCHIVE_DOWNLOAD/PUBLISH 的完整 capability。兼容与文件恢复详见[归档生命周期](../features/archive-lifecycle.md#下载通道升级与恢复)。

### ImgProxy 读取身份

2026-12-14 局部核验：下载已完成但缩略图返回 500 时，先比对当前修订、封存清单、逐图大小和 SHA-256。若 ImgProxy 日志显示打开文件时 `permission denied`，应在容器内分别用默认身份和候选身份实际打开同一张失败图和正常图。NAS 的扩展 ACL 不一定体现在 `ls -l` 中。文件完整时不要删除作品或重新下载。

仅在[网络与可读范围](../security/access-control.md#服务网络和存储矩阵)已核验、候选非 root `UID:GID` 能读原媒体和派生媒体、已保存实际 Compose、环境文件及镜像 ID 后，才在实例环境文件中设置 `PIXISHELF_IMGPROXY_USER` 并叠加覆盖文件。单独设置变量不会改变默认部署。以下以仓库路径为例；现场须沿用原项目名、实际主配置与原镜像，不能用模板替换线上配置。

```bash
docker compose --env-file build/.env -f build/docker-compose.deploy.yml -f build/docker-compose.imgproxy-user.yml config --quiet
docker compose --env-file build/.env -f build/docker-compose.deploy.yml -f build/docker-compose.imgproxy-user.yml up -d --no-deps --pull never --force-recreate imgproxy
```

核对运行身份、两个挂载仍为 `ro`、来源白名单不变，复测异常页、正常页和派生封面在直连及受保护入口均返回正确图片。异常时去掉第二个 `-f`，用原配置和原镜像仅重建 `imgproxy` 回退。后续重建仍须带覆盖文件；只接受单份 Compose 的管理工具应将同一 `user` 字段持久化到实际 `imgproxy` 服务。此操作不需要迁移数据库、改写媒体或重启 Worker。

## 标准发布

**Worker 启动即可能消费任务。旧 Dispatcher 开关已删除，不能创建“在线但不消费”的窗口。** App entrypoint 可自动 deploy migration，已有库遇破坏性升级则会由专用检查阻断；显式迁移流程能将数据库变化与开放 Web 入口分开。

![标准发布泳道](../diagrams/operations/standard-release.svg)

[图源](../diagrams/operations/standard-release.mmd)。管理员负责停写与备份，目标 App 镜像负责迁移，Worker 负责预检/消费；任一步失败都保持调度停止。

1. 记录旧/新 App、Worker 的不可变镜像 ID/digest、实际配置和 migration 状态。阅读目标版本迁移与[专项门禁](./runbooks/schema-and-capability-upgrades.md)。
2. 停止 scheduler 和外部触发，等待活动任务完成或通过业务入口取消收口，再停止 App/Worker。核对无其他写进程或旧消费者。
3. 按[备份恢复基线](./backup-and-recovery.md)建立数据库、原媒体、派生媒体、Pixiv data、配置及版本的同点恢复集合，并验证可恢复。
4. 运行目标版本需要的只读审计，使用目标 App 镜像显式 deploy migration；禁止 `db:push`、盲目标记 migration 完成或手工删列。
5. 准备好恢复消费后启动 Worker，验证 READY 与 capability；再开放 App，完成登录/媒体/任务抽样，最后恢复原本启用的 scheduler 与外部触发。

以下模板从仓库根运行。实际 NAS 若使用别的 Compose 文件，必须先替换并核对路径；不要将其他实例的目录直接照抄。

```bash
docker compose --env-file build/.env -f build/docker-compose.deploy.yml ps -a
docker compose --env-file build/.env -f build/docker-compose.deploy.yml stop scheduler
docker compose --env-file build/.env -f build/docker-compose.deploy.yml stop app worker
```

完成停写、专项审计和一致性备份后：

```bash
docker compose --env-file build/.env -f build/docker-compose.deploy.yml pull app worker
docker compose --env-file build/.env -f build/docker-compose.deploy.yml up -d postgres imgproxy
docker compose --env-file build/.env -f build/docker-compose.deploy.yml run --rm --no-deps \
  --entrypoint prisma app migrate deploy --schema=packages/pixishelf-db/prisma/schema.prisma
docker compose --env-file build/.env -f build/docker-compose.deploy.yml up -d worker
docker compose --env-file build/.env -f build/docker-compose.deploy.yml exec -T worker node dist/healthcheck.cjs --mode=ready
docker compose --env-file build/.env -f build/docker-compose.deploy.yml exec -T worker node dist/capability-audit.cjs
docker compose --env-file build/.env -f build/docker-compose.deploy.yml logs --tail=200 worker
docker compose --env-file build/.env -f build/docker-compose.deploy.yml up -d app
```

capability 必须与目标镜像的 [`production-capabilities.ts`](../../packages/pixishelf-worker/src/production-capabilities.ts) 中完整 type/version/lane inventory 一致。不要用固定任务数量或 `/livez` 代替 READY/capability 门禁。新 App 入口只能在配套 Worker 能力就绪后开放。

已完成所有专项升级的日常版本可以使用：

```bash
sudo bash ./scripts/update-production.sh \
  --compose-file build/docker-compose.deploy.yml --env-file build/.env
```

脚本成对更新 App/Worker，并恢复原本运行的 scheduler；默认拉取镜像。`--no-pull` 使用已有镜像；`--force` 仅允许中断执行中任务，不豁免审计和备份。`PIXISHELF_PRE_UPDATE_HOOK` 是停写后的可执行检查点脚本；未配置时更新脚本只警告，**不会自动创建备份**。首次跨越专用迁移边界应使用上方显式流程。

App 入口完成迁移并就绪后，若当前 Compose 服务列表包含 `media-auth`，脚本复用 App 本地镜像更新网关（`--no-deps --pull never`），按 Compose 健康检查等待并比对两者的镜像 ID；未配置网关则跳过。网关失败时中止升级，Worker 和已暂停的 scheduler 保持停止。脚本仅在 Worker READY 和能力检查通过后恢复本次启动时正在运行的 scheduler，即使其 profile 未显式启用。若上次失败后调度仍停着，重试成功并完成验收后需手动恢复原调度。首次接入网关仍需按[飞牛手册](./runbooks/fnos-traefik.md)配置服务和路由。

## 运行验证与观察

- 开放调度前：实际 HTTPS 登录和 Cookie、画廊查询、原图/视频、派生封面与缺失占位、一个低风险任务、控制操作、三个 lane READY 和 capability 全量匹配。
- 归档变更：连续收件不阻塞、刷新后状态保留、解析、下载与 writer 可同时推进、同 lane 无重叠、旧等待任务可继续；具体验收见[归档收件箱](../features/archive-intake.md)。
- 24–72 小时：异常日志、任务积压/重试、租约、媒体 404、磁盘增长和日志轮转。
- 至少覆盖一次上海时区夜间计划窗口；涉及迁移/退役时按专用手册完成更长观察期，记录真实任务和自动 GC。

全部通过后再恢复原本启用的 scheduler。每次发布记录日期、环境、源码版本、镜像 digest、备份集合、审计/验证结果和未覆盖项；记录放在[运维记录](../records/operations/)，不要把测试数字追加到本基线。

## 故障分流与回退

| 症状                          | 首先检查                                               | 处置入口                                                |
| ----------------------------- | ------------------------------------------------------ | ------------------------------------------------------- |
| migration 或 READY 失败       | migration 历史、挂载权限、FFmpeg/FFprobe、目标版本能力 | 保持 App/调度关闭，修复预检；不绕过门禁                 |
| 重复 claim、租约/状态异常     | 其他消费者、任务/领域状态与日志                        | 停 scheduler、App/Worker 及外部写入，保存现场           |
| 登录、来源或媒体失败          | 可信代理、Cookie、Token、路径、网络/远端限制           | [权限边界](../security/access-control.md)、对应功能规格 |
| 文件或领域状态不一致          | manifest、报告、原件与检查点                           | [领域恢复](./runbooks/domain-recovery.md)               |
| 数据库/原媒体损坏或不兼容降级 | 完整恢复集合及检查点后损失                             | [完整恢复](./backup-and-recovery.md#灾难恢复顺序)       |

服务级回退只允许使用兼容现有 Schema、payload 与 lane 的配套 App/Worker。**归档下载 lane / 双 lane 迁移、旧身份字段删列或后台任务二阶段删列后，不能仅换旧镜像。** 无法证明兼容时优先前向修复；必须降级则在隔离验证后恢复同点集合。不要删除卷、盲清锁或在执行中任务存在时强制回滚 Schema。

构建资产见 [build](../../build/README.md)，发布流水线见 [GitHub 工作流](../../.github/README.md)，历史切换结果见[后台任务切换记录](../records/operations/background-task-cutover-deployment.md)与[收件箱切换记录](../records/operations/archive-intake-cutover-deployment.md)。
