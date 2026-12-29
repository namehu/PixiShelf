import { prisma } from '@/lib/prisma'
import { measureArchiveReadPhase } from '@/lib/archive-read-timing'
import {
  JOB_STATUS_VALUES,
  JOB_TYPE_VALUES,
  videoStreamingOptimizationPayloadSchema,
  type JobStatus
} from '@pixishelf/job-contracts'
import { Prisma } from '@pixishelf/db'
import { z } from 'zod'
import { systemJobWireSelect, toJobDto, toWorkerHealthDto, workerInstanceWireSelect } from './job-serialization'
import { isWorkerHeartbeatFresh } from './worker-heartbeat'
import { logicalArchiveSelect, logicalJobIdentity, readLogicalJobPage, type LogicalCursor } from './logical-job-page'
import {
  dashboardVisibleWhere,
  currentArchiveExecutionWhere,
  unacknowledgedFailureWhere,
  failureNeedsAttention
} from './job-failure-policy'

type JobQueryClient = Pick<Prisma.TransactionClient, 'systemJob' | 'workerInstance'>
type JobDetailClient = JobQueryClient & Pick<Prisma.TransactionClient, 'image'>

const UNFINISHED_JOB_STATUSES: JobStatus[] = ['PENDING', 'RUNNING', 'PAUSING', 'PAUSED', 'RETRY_WAIT', 'CANCELLING']
const TERMINAL_JOB_STATUSES: JobStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED']
const PIXIV_ENRICHMENT_TYPES = [
  'PIXIV_TAG_ENRICHMENT',
  'PIXIV_ARTIST_ENRICHMENT',
  'PIXIV_ARTWORK_ENRICHMENT',
  'PIXIV_SERIES_RECONCILIATION'
] as const

function queryClient(client?: JobQueryClient) {
  return client ?? (prisma as unknown as JobQueryClient)
}

export const listJobsInputSchema = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(100).default(30),
  types: z.array(z.enum(JOB_TYPE_VALUES)).max(JOB_TYPE_VALUES.length).optional(),
  statuses: z.array(z.enum(JOB_STATUS_VALUES)).max(JOB_STATUS_VALUES.length).optional(),
  triggerSources: z
    .array(z.enum(['MANUAL', 'SCHEDULE', 'SYSTEM', 'RETRY', 'LEGACY']))
    .max(5)
    .optional()
})

export async function listJobs(input: z.input<typeof listJobsInputSchema>, client?: JobQueryClient) {
  const parsed = listJobsInputSchema.parse(input)
  const records = await readLogicalJobPage(
    (args) =>
      queryClient(client).systemJob.findMany({ ...args, select: { ...systemJobWireSelect, ...logicalArchiveSelect } }),
    {
      where: {
        definitionVersion: { gte: 1 },
        ...currentArchiveExecutionWhere,
        ...(parsed.types?.length ? { type: { in: parsed.types } } : {}),
        ...(parsed.statuses?.length ? { status: { in: parsed.statuses } } : {}),
        ...(parsed.triggerSources?.length ? { triggerSource: { in: parsed.triggerSources } } : {})
      },
      take: parsed.limit + 1,
      cursor: parsed.cursor
        ? z
            .object({ id: z.string().min(1), createdAt: z.string().datetime() })
            .parse(JSON.parse(Buffer.from(parsed.cursor, 'base64url').toString('utf8')))
        : undefined
    }
  )
  const hasMore = records.length > parsed.limit
  const visible = hasMore ? records.slice(0, parsed.limit) : records
  return {
    items: visible.map((record) => toJobDto({ ...record, createdAt: logicalJobIdentity(record).createdAt })),
    nextCursor:
      hasMore && visible.length
        ? Buffer.from(
            JSON.stringify({
              id: logicalJobIdentity(visible.at(-1)!).id,
              createdAt: logicalJobIdentity(visible.at(-1)!).createdAt.toISOString()
            } satisfies LogicalCursor)
          ).toString('base64url')
        : null
  }
}

// lane 级状态依赖 worker 心跳，保留 now 注入便于在测试中冻结时间，避免偶发 heartbeat 边界抖动导致断言不稳。
export async function getJobDashboard(
  client?: JobQueryClient & Pick<Prisma.TransactionClient, 'archiveImport'>,
  now: () => Date = () => new Date()
) {
  const database = client ?? (prisma as unknown as NonNullable<typeof client>)
  const [
    groups,
    running,
    recent,
    workers,
    activePixivBatchParents,
    unacknowledgedFailureCount,
    unacknowledgedFailures,
    archiveUnfinishedCount
  ] = await Promise.all([
    measureArchiveReadPhase('dashboard.statusCounts', () =>
      database.systemJob.groupBy({
        by: ['status'],
        where: { ...dashboardVisibleWhere, status: { in: UNFINISHED_JOB_STATUSES } },
        _count: { _all: true }
      })
    ),
    measureArchiveReadPhase('dashboard.running', () =>
      database.systemJob.findMany({
        where: {
          definitionVersion: { gte: 1 },
          ...currentArchiveExecutionWhere,
          status: { in: ['RUNNING', 'PAUSING', 'CANCELLING'] }
        },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        take: 3,
        select: systemJobWireSelect
      })
    ),
    measureArchiveReadPhase('dashboard.recent', () =>
      readLogicalJobPage(
        (args) => database.systemJob.findMany({ ...args, select: { ...systemJobWireSelect, ...logicalArchiveSelect } }),
        { where: dashboardVisibleWhere, take: 10 }
      )
    ),
    measureArchiveReadPhase('dashboard.workers', () =>
      database.workerInstance.findMany({ orderBy: { heartbeatAt: 'desc' }, select: workerInstanceWireSelect })
    ),
    measureArchiveReadPhase('dashboard.activeBatchParents', () =>
      database.systemJob.findMany({
        where: {
          definitionVersion: { gte: 1 },
          type: { in: [...PIXIV_ENRICHMENT_TYPES] },
          parentJobId: { not: null },
          status: { in: ['PENDING', 'RUNNING', 'PAUSING', 'PAUSED', 'RETRY_WAIT', 'CANCELLING'] },
          parentJob: {
            is: { status: { notIn: ['PENDING', 'RUNNING', 'PAUSING', 'PAUSED', 'RETRY_WAIT', 'CANCELLING'] } }
          }
        },
        select: { parentJobId: true },
        distinct: ['parentJobId']
      })
    ),
    measureArchiveReadPhase('dashboard.failureCount', () =>
      database.systemJob.count({ where: unacknowledgedFailureWhere })
    ),
    measureArchiveReadPhase('dashboard.failures', () =>
      readLogicalJobPage(
        (args) => database.systemJob.findMany({ ...args, select: { ...systemJobWireSelect, ...logicalArchiveSelect } }),
        { where: unacknowledgedFailureWhere, take: 10 }
      )
    ),
    measureArchiveReadPhase('dashboard.archiveUnfinishedCount', () =>
      database.archiveImport.count({
        where: { publishedArtworkDeletedAt: null, status: { in: ['PENDING', 'RUNNING', 'PAUSED', 'CANCELLING'] } }
      })
    )
  ])

  const activeBatchParentIds = activePixivBatchParents.flatMap((job) => (job.parentJobId ? [job.parentJobId] : []))
  const [batchParents, batchGroups] = activeBatchParentIds.length
    ? await Promise.all([
        measureArchiveReadPhase('dashboard.batchParents', () =>
          database.systemJob.findMany({
            where: { id: { in: activeBatchParentIds }, definitionVersion: { gte: 1 } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: systemJobWireSelect
          })
        ),
        measureArchiveReadPhase('dashboard.batchCounts', () =>
          database.systemJob.groupBy({
            by: ['parentJobId', 'status'],
            where: {
              definitionVersion: { gte: 1 },
              parentJobId: { in: activeBatchParentIds }
            },
            _count: { _all: true }
          })
        )
      ])
    : [[], []]

  return measureArchiveReadPhase('dashboard.serialize', () => {
    // 仅采用新鲜 worker 心跳，过期 presence 不会影响 READY/DRAINING 判定。
    // 历史终态任务持续累积且界面不展示其总数，只统计未结束状态，避免每次扫描整张任务表。
    const counts = createEmptyStatusCounts()
    for (const group of groups) counts[group.status] = group._count._all
    const runningJobs = running.map(toJobDto)
    const batchCounts = new Map<string, Record<JobStatus, number>>()
    for (const group of batchGroups) {
      if (!group.parentJobId) continue
      const current = batchCounts.get(group.parentJobId) ?? createEmptyStatusCounts()
      current[group.status] = group._count._all
      batchCounts.set(group.parentJobId, current)
    }
    const activeBatches = batchParents.map((parent) => {
      const parentJob = toJobDto(parent)
      const childCounts = batchCounts.get(parent.id) ?? createEmptyStatusCounts()
      const totalCount = JOB_STATUS_VALUES.reduce((total, status) => total + childCounts[status], 0)
      const completedCount = TERMINAL_JOB_STATUSES.reduce((total, status) => total + childCounts[status], 0)
      const status = collapsedBatchStatus(childCounts)
      counts[status] += 1
      return {
        id: parent.id,
        type: parent.type,
        status,
        progress: totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : parent.progress,
        totalCount,
        completedCount,
        remainingCount: Math.max(0, totalCount - completedCount),
        failedCount: childCounts.FAILED,
        currentJob: runningJobs.find((job) => job.parentJobId === parent.id) ?? null,
        parentJob
      }
    })
    const workerDtos = workers.map(toWorkerHealthDto)
    const timestamp = now()
    const freshWorkers = workerDtos.filter((worker) => isWorkerHeartbeatFresh(worker.heartbeatAt, timestamp))
    const laneNames = ['ARCHIVE_RESOLVE', 'ARCHIVE_DOWNLOAD', 'BACKGROUND_WRITER'] as const
    const lanes = laneNames.map((executionLane) => {
      const runningJob = runningJobs.find((job) => job.executionLane === executionLane) ?? null
      // 状态优先级：先看是否有运行中的 job；否则看是否有 fresh 的 READY/STOPPING worker，最后才是 ERROR。
      const ready = freshWorkers.some(
        (worker) =>
          worker.status === 'READY' &&
          worker.capabilities.some((capability) => capability.executionLane === executionLane)
      )
      const draining = freshWorkers.some(
        (worker) =>
          worker.status === 'STOPPING' &&
          worker.capabilities.some((capability) => capability.executionLane === executionLane)
      )
      return {
        executionLane,
        status: runningJob
          ? ('RUNNING' as const)
          : ready
            ? ('READY' as const)
            : draining
              ? ('DRAINING' as const)
              : ('ERROR' as const),
        runningJob
      }
    })
    return {
      queuedCount: counts.PENDING + counts.RETRY_WAIT,
      activeCount: counts.RUNNING + counts.PAUSING + counts.CANCELLING,
      archiveUnfinishedCount,
      runningJob: runningJobs[0] ?? null,
      runningJobs,
      activeBatches,
      lanes,
      unacknowledgedFailureCount,
      unacknowledgedFailures: unacknowledgedFailures.map((record) =>
        toJobDto({ ...record, createdAt: logicalJobIdentity(record).createdAt })
      ),
      recentJobs: recent.map((record) => toJobDto({ ...record, createdAt: logicalJobIdentity(record).createdAt })),
      workers: workerDtos
    }
  })
}

function createEmptyStatusCounts() {
  return Object.fromEntries(JOB_STATUS_VALUES.map((status) => [status, 0])) as Record<JobStatus, number>
}

function collapsedBatchStatus(counts: Record<JobStatus, number>): JobStatus {
  if (counts.CANCELLING > 0) return 'CANCELLING'
  if (counts.PAUSING > 0) return 'PAUSING'
  if (counts.RUNNING > 0) return 'RUNNING'
  if (counts.PENDING > 0) return 'PENDING'
  if (counts.RETRY_WAIT > 0) return 'RETRY_WAIT'
  return 'PAUSED'
}

export async function getJobById(jobId: string, client?: JobQueryClient) {
  const parsedId = z.string().min(1).parse(jobId)
  const record = await queryClient(client).systemJob.findUnique({
    where: { id: parsedId, definitionVersion: { gte: 1 } },
    select: systemJobWireSelect
  })
  return record ? toJobDto(record) : null
}

export async function getBackgroundJobDetail(jobId: string, client?: JobDetailClient) {
  let record = await queryClient(client).systemJob.findUnique({
    where: { id: z.string().min(1).parse(jobId), definitionVersion: { gte: 1 } },
    select: { ...systemJobWireSelect, failureAcknowledgement: { select: { jobId: true } } }
  })
  if (record && ['ARCHIVE_IMPORT', 'ARCHIVE_DOWNLOAD', 'ARCHIVE_PUBLISH'].includes(record.type)) {
    const current = await queryClient(client).systemJob.findFirst({
      where: { archiveImport: { is: { executions: { some: { jobId: record.id } } } } },
      select: { ...systemJobWireSelect, failureAcknowledgement: { select: { jobId: true } } }
    })
    if (current) record = current
  }
  if (!record) return null
  let videoOptimizationTarget: { imageId: number; artworkId: number; title: string; filename: string } | null = null
  if (record.type === 'VIDEO_STREAMING_OPTIMIZATION') {
    const payload = videoStreamingOptimizationPayloadSchema.safeParse(record.payload)
    if (payload.success) {
      const image = await (client ?? (prisma as unknown as JobDetailClient)).image.findFirst({
        where: {
          id: payload.data.imageId,
          artwork: { is: { deletedAt: null, archiveLifecycleState: 'ACTIVE' } }
        },
        select: { id: true, path: true, artwork: { select: { id: true, title: true } } }
      })
      if (image?.artwork) {
        videoOptimizationTarget = {
          imageId: image.id,
          artworkId: image.artwork.id,
          title: image.artwork.title,
          filename: image.path.replaceAll('\\', '/').split('/').at(-1)!
        }
      }
    }
  }
  return { ...toJobDto(record), failureNeedsAttention: failureNeedsAttention(record), videoOptimizationTarget }
}

export type BackgroundJobDetail = NonNullable<Awaited<ReturnType<typeof getBackgroundJobDetail>>>
