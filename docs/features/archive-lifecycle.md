---
status: current
scope: URL 归档的文件准备、数据库发布、维护保留及版本恢复边界
last-verified: 2026-11-02
sources:
  - packages/pixishelf-job-executors/src/archive/executor.ts
  - packages/pixishelf-job-executors/src/archive/provider-governor.ts
  - packages/pixishelf-job-executors/src/archive/publisher.ts
  - packages/pixishelf-job-executors/src/archive/storage.ts
  - packages/pixishelf-job-executors/src/archive/maintenance-executor.ts
  - packages/pixishelf-db/prisma/schema.prisma
  - packages/pixishelf/services/archive/archive-download-control.ts
---

# 归档生命周期与恢复

[来源发现](./archive-discovery.md)负责候选，[收件箱](./archive-intake.md)负责冻结解析与下载意图，本文负责文件何时可以被视为正式作品，以及失败后如何继续。删除后的用户操作和持久防重复下载语义见[归档回收站](./archive-trash.md)。

## 从发现到发布

![归档发现、收件与发布泳道图](../diagrams/features/archive-flow.svg)

[Mermaid 源文件](../diagrams/features/archive-flow.mmd)。依据：archive-intake 服务，以及 Worker 的 resolver、executor、publisher 与 storage。泳道按责任区分，三个执行通道仍处于同一个 Worker。

`ArchiveImport.id` 贯穿整项归档，`systemJobId` 指向当前执行，`phase` 区分 LEGACY、DOWNLOAD、PUBLISH；阶段关联保留每次执行和重试。`ARCHIVE_DOWNLOAD` 在下载通道批量保存逐图结果、执行全部媒体长度/SHA-256/尺寸校验并生成 manifest。流和 reporter 停止、所有句柄关闭后，同一个 fenced finalizer 复核当前任务、generation、控制和清理意图，保存封存摘要，创建幂等 `ARCHIVE_PUBLISH`，CAS 切换当前阶段并完成下载任务。

`ARCHIVE_PUBLISH` 在 writer 中只读取封存清单和检查点，核对绑定、来源删除意图与作品 ACTIVE 状态，再 rename 到正式 revision。它不发网络请求或再次全量读取/hash 媒体。发布短事务沿用创作者/归档发布锁，更新 Artwork、来源、标签、阅读版本、Image 和当前 revision，最后完成整项归档。rename 成功而事务失败时保留目录，重试同发布阶段；身份未知目录不得覆盖。正常读取只采用已提交的发布指针。

2026-10-29 局部核验：新归档使用覆盖协议 version 2，配套 Worker 保留 version 1 处理历史任务。下载范围、显式补全保留阅读／媒体身份和旧部分修订退休的规则见[部分归档与补全](./archive-partial-coverage.md)，版本门槛见[专项升级与恢复](../operations/runbooks/archive-partial-coverage.md)。以下“全部媒体”指冻结下载计划的全部项，部分计划不宣称已下载原站全部内容。

### 下载期间的保存方式

2026-10-29 局部核验：下载流程为读取已有清单 → 按配置并发下载 → 更新内存进度 → 批量保存 → 完成后交接发布。不引入 Redis 或新队列。阈值依据 [download-checkpoints.ts](../../packages/pixishelf-job-executors/src/archive/download-checkpoints.ts)。

| 数据                                                 | 保存时机                                                                      |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| 当前图片、已接收字节、速度、当前尝试与响应地址       | 下载期间先放内存；数据块到达不写数据库                                        |
| 逐图成功／失败结果、最近响应地址、汇总计数与进度事件 | 每 5 秒或累计完成／失败 10 张时，在同一短事务中保存；没有图片变化时仅更新进度 |
| 任务开始、暂停、取消、正常停机、下载结束与发布交接   | 立即保存；停止时先结束流，再将最后一批结果放进原有状态结算事务                |

正常暂停后继续、Worker 正常停机后重启均复用已经保存的图片。原站要求登录等情况导致暂停时，Worker 等待当前下载流结束，在暂停事务中保存最后的检查点，并将数据库中仍为下载中的图片恢复为待下载。已完成图片与失败诊断保留。突然退出时，最后一批结果可能尚未写库；下次执行复用数据库已有结果指向的完整文件；最后尚未写库的一批图片重新下载，不额外维护文件恢复索引。页面的速度、逐图状态与下载地址随批次刷新，不保证逐秒更新；当前下载面板超过 15 秒未收到新采样才提示数据中断，为提交及 SSE 送达留出余量。

下载和文件校验不占用数据库事务；不再为每张图的开始、拿到响应地址、完成分别开启事务。批次保存的已知回滚或未启动错误最多尝试三次，持续故障仍停止任务并保留文件。

### 下载重试与继续

DOWNLOAD 阶段的整项重试、单张重试和继续共用轻量控制服务。请求只提交入队状态和执行准备意图，不读取完整来源元数据或来源证明、不重置图片明细、不重算图片汇总。页面显示“已入队”，原图片状态和汇总可暂时保留到 Worker 开始准备；这不表示已经下载完成。画质限制、冻结的默认标签、优先级、重试父任务和旧失败确认继续保留。PUBLISH 与 LEGACY 阶段沿用原恢复路径。

管理员显式继续 DOWNLOAD 任务时，保留同一 job 和已记录的执行次数。如果次数已达上限，入队事务同时补足下一次领取所需的预算。已有剩余预算时沿用原上限，Worker 自动重试继续使用任务的上限。改用展示图并继续也使用这条规则。[下载继续预算修复记录](../records/features/archive-download-resume-budget-2026-11-05.md)

`ArchiveImportExecution.pendingDownloadPreparation` 保存 `{scope:'ALL_INCOMPLETE'}` 或 `{scope:'ITEM',itemId}`，历史记录默认 SQL NULL，不回填；不改变 SystemJob payload 或 definition version。重试为新 job 写意图，继续为当前 job 写 `ALL_INCOMPLETE`。Worker 在原有 fenced start 事务中验证当前绑定、DOWNLOAD 阶段、来源和清理门禁，然后按意图重置未完成图片的状态、尝试次数、错误和起止时间，并在同事务清空意图。COMPLETED 检查点不重置。随后重新加载图片、计算汇总，再冻结未选中旧失败的 INHERITED 诊断。

准备事务回滚时意图和旧图片状态共同保留；提交后重启只恢复当前执行，不会再次抹除本轮产生的新失败。用户再次显式继续会写入新的整项准备意图。NULL 的旧记录沿用原有恢复行为。每次入队事件记录原重试范围，已消费意图无需永久留在执行记录上。

`archive.actionMany` 的 `scope:'DOWNLOAD'` 只接受 RETRY/RESUME，最多 100 个目标，且 scope 进入幂等指纹。新范围在一个短事务内创建并锁定操作头、批量读取轻量目标、按旧 job ID 排序锁定候选任务，再复核绑定。非下载目标逐项返回 CONFLICT，不转入旧串行路径。无效状态、清理中的任务和已有活动来源逐项排除；本批多个失败归档指向同一 Provider/外部 ID 时按 task ID 字典序选取一个候选。现有活动来源部分唯一索引继续约束并发。

归档状态通过带旧 job、旧状态、DOWNLOAD 阶段和无清理意图条件的批量 CAS 先转为 PENDING，只为返回的赢家批量创建重试 job 或恢复原 job，再一次提交阶段绑定、确认、事件、目录摘要和逐项结果。锁顺序为旧 job → 归档 CAS；不取得创作者目录、发布、上传者或来源全局锁，不删除旧 lease。业务无效项不阻止其他项；任何数据库错误使该 DOWNLOAD 组连同操作头一起原子回滚。响应丢失时必须用原幂等键、原目标和 scope 重放确认，不能通过当前列表重新推导目标。

原来不带 scope 的批量调用仍保留逐项事务和未完成操作续跑语义。前端将混合选择分为下载组和发布／旧任务组并行提交，各自保存幂等键、操作 ID 和结果；下载响应返回即可刷新和展示入队结果，另一组失败不影响已提交下载。结果未知的组保留原请求并提供直接重试入口，即使目标已移出当前筛选也能确认原操作。

### 原站请求的内存限速

2026-12-17 局部核验：[请求控制器](../../packages/pixishelf-job-executors/src/archive/provider-governor.ts)在单 Worker 内按来源共享请求间隔。一般请求间隔 250～500 ms，SEARCH 后保留 3 秒。E-Hentai 下载请求另设最小间隔 1.5 秒，每 100 次下载请求后休息 60 秒，跨任务累计。图片页、刷新和媒体请求分别计数，重试同样受控。并发设置只决定同时传输的上限，不能提高请求频率。批次休息期间可取消、暂停，解析和搜索不占用下载名额。这些是本地保护参数，不是原站公布的安全阈值。

[E-Hentai Provider](../../packages/pixishelf-job-executors/src/archive/providers/e-hentai.ts)识别 HTTP 200 HTML 正文开头的临时 IP 封禁通知，按 `REMOTE_RATE_LIMITED` 暂停并显示预计恢复时间，期限无法识别时按 24 小时冷却，不保存响应正文。EH 的 HTTP 429／509 优先使用 Retry-After，缺省冷却 15 分钟。连续 5 次未解析出媒体地址时也暂停，冷却 30 分钟并提示检查页面；保留响应异常分类，不把它当作已确认的封禁。成功解析出地址即重置计数。

[队列领取](../../packages/pixishelf-job-runtime/src/queue-repository.ts)跳过 `archive_provider_throttles.penaltyUntil` 尚未到期的同来源下载，发布、取消和其他来源不受影响。`archive.listTasks` 为等待冷却的下载返回 `providerCooldownUntil`。到期后排队项可再次领取；触发保护的任务保留检查点、处于暂停状态，仍需管理员继续。提前继续只会入队，不能绕过冷却。

普通请求的间隔、批次和并发名额仅保存在进程内，许可随请求失败或媒体流结束／销毁释放。冷却截止时间写入数据库，控制器首次使用时加载，重启仍有效。Web 上传者识别与 Worker 不实时同步进程内状态；本设计面向单 Worker，不提供跨进程全局限速。旧 `nextRequestAt` 和 `archive_provider_request_leases` 不参与放行，无需迁移。

### Generation 与清理

每次未封存执行接管都登记 `.archive-staging/<importId>--<executionToken>`，媒体最终文件也携带 token，且不覆盖已有文件。文件通过原有校验、关闭/fsync 后按批次保存结果。恢复将已保存结果指向的文件复制到新代，并核验长度与 SHA-256；有效文件不走网络，缺失、损坏或尚未保存结果的图片补下载。全部完成后不再写封存代。

`cleanupRequestedAt` 是领取、控制与交接门禁。清理先 CAS 保存意图，确认没有当前执行，再只删除登记且明确 `drainedAt` 的代。lease 过期不代表旧 I/O 停止；没有 drain 证据的旧代保留为隔离 orphan，不能在线按超时盲删。旧版本已 rename 未发布的目录必须核对 manifest 来源/导入身份和持久检查点后才能复用或清理；未知身份保留原样并报冲突。普通扫描无论环境排除列表如何配置，均硬排除 `sources`、`.archive-staging`、`.trash`。

2026-11-03 局部核验：DOWNLOAD 任务在首次执行前排队或暂停时，可以没有任何 staging generation 和当前 generation 指针；清理仍保存原意图与目录检查点，完成后清除 `cleanupRequestedAt`，不要求先启动下载。PUBLISH／LEGACY 缺少 generation、当前指针存在但没有 generation 记录，以及已有 generation 缺少 drain 证明时仍拒绝清理。旧版本因此失败并遗留清理标记的恢复步骤见[领域恢复手册](../operations/runbooks/domain-recovery.md#未开始下载时清理失败)。

这不是跨数据库和文件系统的分布式事务。文件准备后事务失败可能留下未发布目录；重试复用已验证文件并重新完成发布，取消或清理由持久维护任务收口，不把孤立文件直接暴露。更新同一来源身份仍保留人工标题／描述覆盖、受保护标签和创作者关系；普通重建媒体使旧阅读状态失效；显式补全按[部分归档规则](./archive-partial-coverage.md#详情与阅读)保留已验证的媒体身份和阅读。不同 E-Hentai 版本身份保留独立作品，见[版本关系](./archive-intake.md#e-hentai-版本关系与归档身份)。

本次批量保存不变更 schema。升级或回退 Worker 前停止调度并等待活动任务退出，保留数据库及暂存媒体；旧版只能复用已入库的结果，最后未保存的一批可能重新下载。恢复单位沿用[备份基线](../operations/backup-and-recovery.md)，验证范围见[批量下载验证记录](../records/features/archive-download-batches-2026-10-29.md)。

## 执行责任

URL 解析、来源扫描、发现批次及标题预览使用 `ARCHIVE_RESOLVE`；归档下载、恢复复制与完整性校验使用 `ARCHIVE_DOWNLOAD`；发布、原媒体／派生媒体处理和维护使用 `BACKGROUND_WRITER`。每个通道最多一个有效执行，三者可同时推进。下载 A 进入等待入库后即释放下载通道供 B 使用。三通道共享进程、网络、数据库和挂载，不是操作系统资源隔离。

单件归档内部可配置 1–8 条媒体流，每次启动、恢复或重试时冻结，运行中不能调整；这不改变每条通道的任务并发。任务、版本与通道的完整清单由共享契约和 Executor Registry 决定，Worker READY 与 capability audit 都必须通过。领取围栏、租约和计划物化机制见[后台任务业务链路](../architecture/background-job-business-flows.md)。

## 归档维护与保留

归档文件生命周期统一由 `ARCHIVE_MAINTENANCE` 在 writer lane 执行：

| Action                    | 责任                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `CLEAN_STAGING`           | 清理已持久化的归档 staging intent                                                                      |
| `TRASH_ARCHIVE`           | 将已发布归档移入回收区并推进领域状态                                                                   |
| `RESTORE_ARCHIVE`         | 在保留期限内恢复回收区归档                                                                             |
| `RECONCILE`               | 发现孤立/到期 intent，并为每个目标幂等创建子任务                                                       |
| `PURGE_ARCHIVE`           | 到期后受根目录约束地删除归档文件和对应领域记录                                                         |
| `RETIRE_PARTIAL_REVISION` | 补全发布后清理有完整替代证据的旧部分实体；[专用规则](./archive-partial-coverage.md#补全后的旧副本退休) |

默认启用的 `archive_maintenance_reconcile` 由中央计划在上海时间 `00:00-08:00` 窗口内物化当天任务，按优先级执行；当前不提供单项执行时间编辑。`RECONCILE` 父任务只发现和创建按目标隔离的维护子任务，不在发现事务中做文件 I/O；子任务继续经过 writer lane、路径边界、发布互斥和 fenced 终态检查。正常作品删除与归档任务操作也写入同一中央维护流程，不依赖 Next.js 进程内队列。

默认启用的 `archive_intake_retention_cleanup` 同样按中央统一窗口和优先级执行。终态收件项目、已完成批量操作、已完成/失败/取消的上传者扫描记录、无项目的旧 submission 和历史冻结流程中过期的 `ArchivePreviewSession` 保留 30 天后分批清理。该保留任务不会删除来源身份和游标；只有管理员显式删除来源时才移除。该任务只删除操作历史和冻结预览，不删除 `ArchiveImport`、`SystemJob`、`Artwork`、`ArchiveRevision`、`Image` 或任何媒体文件。

## 下载通道升级与恢复

升级前停止调度、App、旧 Worker 及外部文件写入者，确认旧 Worker 进程已经退出，按[备份基线](../operations/backup-and-recovery.md)保存数据库、原媒体（含隐藏 staging）、派生媒体、配置及配套镜像的同点恢复集合。先部署 `20261023000000_archive_download_lane_enum` 和 `20261023001000_archive_download_lane`，再运行配套 App/Worker；SQL 仅改变结构和阶段关联，不搬动文件。旧代码仍可能覆盖共享文件，禁止混跑或直接降级镜像。

旧 `ARCHIVE_IMPORT@1/@2` 保留原 type/lane，兼容执行器仅在 fenced 事务中创建下载后继并写 HANDOFF 结果。v1 默认标签为空，v2 沿用冻结值；不可可靠辨认的旧来源保持未知。原可执行时间、退避和重试预算保留；暂停需用户恢复，PAUSING/CANCELLING 优先服从控制，耗尽预算的失败任务不自动复活。显式重试创建新阶段任务。旧部分完成 staging 在下载阶段核验复用，已 rename 的完整版本只读核验后封存原目录，不搬回、不重复下载。

正常重启不需要人工解除目录锁。失联旧代不妨碍新代下载；离线清理 orphan 前必须确认所有写入者退出，对照 generation、manifest、当前指针和发布 revision 保存恢复依据。任何已发布目录不能作为 staging 清理目标。

### 下载控制准备意图升级与回退

`20261102120000_archive_download_preparation` 只增加可空 JSON 字段、删除 `system_jobs.artist_job_enqueue_lock` 语句触发器，并使 `guard_artist_job_command` 对 ARCHIVE_DOWNLOAD 提前返回；其他任务行级创作者校验、创作者表触发器和共享 `lock_artist_merge_catalog` 函数保留。迁移不回填图片、不读取媒体、不改历史迁移。正常 PAUSED 由运行时状态转换原子释放 lease，claim 保留过期 lease 回收。

发布前按[一致性检查点](../operations/backup-and-recovery.md#发布前一致性检查点)保存匹配数据库、媒体、配置及 App／Worker 镜像，记录 migration 状态；停止旧 Worker 后执行 generate/deploy，配套切换 App 和 Worker。旧 Worker 不理解准备意图，禁止混跑。保持当前 payload/version 不能作为旧 Worker 可安全执行的证明。独立 PostgreSQL 升级与回归结果见[验证记录](../records/features/archive-download-control-2026-11-02.md)；该记录不代表已部署生产。

回退先停止新提交，保持新 Worker 消费当前绑定且仍可执行的下载准备意图，确认以下只读查询为 0 后停止新 Worker，再评估其余版本门禁并切换匹配旧版本。历史已失败／已取消执行可能保留意图，不要求历史全表归零，不手工清空意图伪造完成。

```sql
SELECT count(*)
FROM archive_import_executions AS execution
JOIN archive_imports AS import ON import.id = execution."archiveImportId"
  AND import."systemJobId" = execution."jobId"
JOIN system_jobs AS job ON job.id = execution."jobId"
WHERE execution."pendingDownloadPreparation" IS NOT NULL
  AND import.phase = 'DOWNLOAD'
  AND import.status IN ('PENDING', 'RUNNING', 'PAUSED')
  AND job.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'PAUSING', 'PAUSED');
```

无法安全消费、存在不能确认的执行状态，或其他 schema／媒体协议不兼容时，保留现场并使用配套数据库、媒体、配置和镜像检查点恢复；不新增补偿队列或手工媒体重置工具。正式覆盖与数据损失仍须按备份基线由实例管理员批准。本次仅准备发布方案，不执行生产迁移。

## 自动入队升级与恢复

`20260909100000_archive_intake_download_mode` 新增下载模式和 `SKIPPED` 终态，历史模式默认 MANUAL，画质仍默认 ORIGINAL。正式升级按[备份与恢复](../operations/backup-and-recovery.md)建立一致性检查点，以 generate/deploy 流程部署迁移并同步升级 App/Worker。开发验证使用隔离库，不迁移现有收藏库。

回滚前停止新提交并等待或取消活动任务；保留新增字段与已创建任务，不通过降级 SQL 删除记录或媒体。旧 Worker 不执行自动衔接，旧 App 不理解 SKIPPED，不能混合版本继续处理自动模式记录；可恢复同一版本，或在停写后成组恢复数据库与媒体检查点。

## 运维不变量

1. lane migration 是旧 Worker 的回滚边界；迁移后不得启动不理解 lane 的消费者。
2. 切换前必须停止调度和写入者、通过专用只读 audit，并建立数据库、原媒体、派生媒体、配置和镜像 digest 的一致性检查点。
3. 旧中央切换开关已退役，设置为 false 不能禁止消费；维护必须停止 App、scheduler、Worker 和外部写入者。只允许启动兼容当前 schema 的版本；退回旧消费者须整体恢复切换前检查点。
4. 归档清理和永久删除只能由 writer lane 中的持久维护任务执行，不能用页面循环或手工删目录代替。

通用操作顺序见[部署基线](../operations/deployment.md)和[备份与恢复](../operations/backup-and-recovery.md)。任务控制、传输状态与失败重试见[收件箱](./archive-intake.md)，租约与能力校验见[后台任务架构](../architecture/background-job-business-flows.md)。
