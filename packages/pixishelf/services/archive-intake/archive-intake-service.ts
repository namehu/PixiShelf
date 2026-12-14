import { intakeItemWireSelect, type IntakeItemWire } from './archive-intake-wire'
import { readIntakeSourceFacts, type IntakeSourceFacts } from './archive-intake-source-facts'
import { hashSubmittedUrl, validateSubmittedUrl, safeThumbnailUrl } from './archive-intake-url'
export { hashSubmittedUrl } from './archive-intake-url'
import { randomUUID } from 'node:crypto'
import {
  ARCHIVE_UPLOADER_IDENTITY_LOCK_NAMESPACE,
  archiveResolveItemPayloadSchema,
  archiveUploaderIdentityLockKey,
  archiveUploaderUrlLockKey,
  ARCHIVE_COVERAGE_DEFINITION_VERSION,
  ARCHIVE_ORIGINAL_UPGRADE_DEFINITION_VERSION,
  archiveDownloadScopeSchema
} from '@pixishelf/job-contracts'
import { Prisma, type PrismaClient, lockCreatorCatalog } from '@pixishelf/db'
import { ArchiveIntakeStatus } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { canManuallyRetryIntakeFailure } from '@/lib/archive-intake-retry'
import { measureArchiveReadPhase } from '@/lib/archive-read-timing'
import {
  archiveRequestFingerprint,
  runArchiveBulkOperation,
  type ArchiveBulkTargetResult
} from '@/services/archive/archive-bulk-operation'
import { ArchiveError } from '@/services/archive/errors'
import { archiveProviderRegistry } from '@/services/archive/provider-registry'
import { archiveWireErrorMessage } from '@/services/archive/archive-redaction'
import { writeJobEvent, writeJobEvents, type JobEventWriteInput } from '@/services/background-task/job-event-service'
import {
  assertArchiveIntakeSourceProof,
  captureArchiveIntakeSourceProofs,
  hasArchiveIntakeSourceProof
} from './archive-intake-source-proof'
import { INTAKE_SUBMISSION_TRANSACTION_OPTIONS, IntakeSubmissionTrace } from './intake-submission-transaction'

const ACTIVE_INTAKE_STATUSES = ['QUEUED', 'RESOLVING', 'RETRY_WAIT', 'READY', 'STALE'] as const
const INTAKE_CAPACITY = 1_000
const INTAKE_CREATE_LIMIT = 100
const BULK_TARGET_LIMIT = 100
const INTAKE_CAPACITY_LOCK_NAMESPACE = 20_260_820
const INTAKE_IDEMPOTENCY_LOCK_NAMESPACE = 20_260_821
const RESOLVE_QUEUE_ID = 'archive-resolve'

export const createArchiveIntakeSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(180),
    urls: z.array(z.string().max(2_048)).min(1).max(INTAKE_CREATE_LIMIT),
    downloadMode: z.enum(['AUTO', 'MANUAL']).default('MANUAL'),
    quality: z.enum(['ORIGINAL', 'DISPLAY']).default('DISPLAY'),
    downloadScope: archiveDownloadScopeSchema.default('ALL')
  })
  .strict()

export const replaceArchiveIntakeSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(180),
    itemId: z.string().trim().min(1).max(128),
    url: z.string().trim().min(1).max(2_048)
  })
  .strict()

export const archiveIntakeListSchema = z
  .object({
    itemId: z.string().trim().min(1).max(128).optional(),
    view: z.enum(['ACTIVE', 'FAILED', 'ENQUEUED', 'CANCELLED']).default('ACTIVE'),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    submissionId: z.string().min(1).max(128).optional(),
    providerKey: z.string().trim().min(1).max(50).optional(),
    search: z.string().trim().min(1).max(500).optional()
  })
  .strict()

export const archiveIntakeManySchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(180),
    itemIds: z
      .array(z.string().trim().min(1).max(128))
      .min(1)
      .max(BULK_TARGET_LIMIT)
      .transform((values) => [...new Set(values)])
  })
  .strict()

export interface ArchiveIntakeServiceDependencies {
  database?: PrismaClient
  now?: () => Date
  uuid?: () => string
  validateUrl?: (url: string) => void
}

export async function createArchiveIntakeSubmission(
  input: z.input<typeof createArchiveIntakeSchema>,
  requestedByUserId: string,
  dependencies: ArchiveIntakeServiceDependencies = {}
) {
  const database = getDatabase(dependencies)
  const parsed = createArchiveIntakeSchema.parse(input)
  const trace = new IntakeSubmissionTrace()
  return trace.run(
    { operation: 'createArchiveIntakeSubmission', submissionKey: parsed.idempotencyKey, itemCount: parsed.urls.length },
    () =>
      database.$transaction(
        (transaction) =>
          createArchiveIntakeSubmissionInTransaction(parsed, requestedByUserId, transaction, {
            ...dependencies,
            trace
          }),
        INTAKE_SUBMISSION_TRANSACTION_OPTIONS
      )
  )
}

export async function createArchiveIntakeSubmissionInTransaction(
  input: z.input<typeof createArchiveIntakeSchema>,
  requestedByUserId: string,
  transaction: Prisma.TransactionClient,
  dependencies: Pick<ArchiveIntakeServiceDependencies, 'now' | 'uuid' | 'validateUrl'> & {
    trace?: IntakeSubmissionTrace
  } = {}
) {
  const parsed = createArchiveIntakeSchema.parse(input)
  const now = dependencies.now ?? (() => new Date())
  const uuid = dependencies.uuid ?? randomUUID
  const rawUrls = parsed.urls.map((url) => url.trim()).filter(Boolean)
  if (rawUrls.length === 0) throw new ArchiveError('INVALID_URL', '至少需要一个非空归档链接')
  const requestHash = archiveRequestFingerprint({
    urls: rawUrls,
    downloadMode: parsed.downloadMode,
    quality: parsed.quality,
    downloadScope: parsed.downloadScope
  })

  const identities = new Map<string, { providerKey: string; externalId: string }>()
  for (const url of new Set(rawUrls)) {
    try {
      const { providerKey, externalId } = validateSubmittedUrl(url, dependencies.validateUrl)
      identities.set(url, { providerKey, externalId })
    } catch {
      // Invalid entries are counted below, without creating an intake or changing a decision.
    }
  }
  // Discovery intake already holds this lock before gallery locks. Direct URL intake uses
  // the same order, so a successful explicit submission and a defer decision are atomic.
  await lockCreatorCatalog(transaction)
  for (const key of [
    ...new Set(
      [...identities.values()].map(({ providerKey, externalId }) =>
        archiveUploaderIdentityLockKey(providerKey, externalId)
      )
    )
  ].sort()) {
    await lockKey(transaction, ARCHIVE_UPLOADER_IDENTITY_LOCK_NAMESPACE, key)
  }

  // 并发场景下先锁幂等键，再锁容量队列，避免重复重放和容量竞争带来的“双重可见项目”。
  dependencies.trace?.phase('idempotencyLock')
  await lockKey(transaction, INTAKE_IDEMPOTENCY_LOCK_NAMESPACE, parsed.idempotencyKey)
  dependencies.trace?.phase('stateChecks')
  const existing = await transaction.archiveIntakeSubmission.findUnique({
    where: { idempotencyKey: parsed.idempotencyKey }
  })
  if (existing) {
    if (existing.requestHash !== requestHash || existing.requestedByUserId !== requestedByUserId) {
      throw new ArchiveError('STATE_CONFLICT', '该幂等键已绑定到不同的归档链接提交')
    }
    if (dependencies.trace) dependencies.trace.replayed = true
    dependencies.trace?.phase('serialization')
    return serializeSubmission(transaction, existing.id)
  }

  dependencies.trace?.phase('capacityLock')
  await lockKey(transaction, INTAKE_CAPACITY_LOCK_NAMESPACE, RESOLVE_QUEUE_ID)
  dependencies.trace?.phase('stateChecks')
  let remainingCapacity =
    INTAKE_CAPACITY -
    (await transaction.archiveIntakeItem.count({ where: { status: { in: [...ACTIVE_INTAKE_STATUSES] } } }))
  const timestamp = now()
  const deletedItems = await transaction.archiveDeletedIdentity.findMany({
    where: { canonicalUrl: { in: rawUrls } },
    select: { canonicalUrl: true, purgedAt: true }
  })
  const deletedByUrl = new Map<string, (typeof deletedItems)[number]>()
  for (const item of deletedItems) {
    // canonicalUrl is indexed, not unique. An unfinished cleanup must not be
    // hidden by another identity's completed deletion for the same URL.
    if (!deletedByUrl.has(item.canonicalUrl) || !item.purgedAt) deletedByUrl.set(item.canonicalUrl, item)
  }
  const activeItems = await transaction.archiveIntakeItem.findMany({
    where: {
      normalizedUrlHash: { in: [...new Set(rawUrls.map(hashSubmittedUrl))] },
      status: { in: [...ACTIVE_INTAKE_STATUSES] }
    },
    orderBy: { queueOrder: 'asc' },
    select: { id: true, submittedUrl: true, normalizedUrlHash: true }
  })
  // Preserve findFirst's earliest-by-hash selection and exact URL comparison.
  const activeByHash = new Map<string, (typeof activeItems)[number]>()
  for (const item of activeItems) {
    if (!activeByHash.has(item.normalizedUrlHash)) activeByHash.set(item.normalizedUrlHash, item)
  }
  dependencies.trace?.phase('intakeWrite')
  const submission = await transaction.archiveIntakeSubmission.create({
    data: {
      id: uuid(),
      idempotencyKey: parsed.idempotencyKey,
      requestHash,
      requestedByUserId,
      rawCount: rawUrls.length,
      acceptedCount: 0,
      invalidCount: 0,
      duplicateCount: 0,
      rejectedCount: 0,
      createdAt: timestamp
    }
  })

  let acceptedCount = 0
  let invalidCount = 0
  let duplicateCount = 0
  let rejectedCount = 0
  // firstSeen 去重仅用于“本次提交体”内的重复 URL；全局去重由 normalizedUrlHash + 活跃状态查询负责。
  const firstSeen = new Map<string, string | null>()
  const jobs: Prisma.SystemJobCreateManyInput[] = []
  const intakeItems: Prisma.ArchiveIntakeItemCreateManyInput[] = []
  const events: JobEventWriteInput[] = []

  for (const submittedUrl of rawUrls) {
    if (firstSeen.has(submittedUrl)) {
      duplicateCount += 1
      continue
    }
    firstSeen.set(submittedUrl, null)

    if (!identities.has(submittedUrl)) {
      invalidCount += 1
      continue
    }

    const deleted = deletedByUrl.get(submittedUrl)
    if (deleted && (parsed.downloadMode === 'AUTO' || !deleted.purgedAt)) {
      rejectedCount += 1
      continue
    }
    const normalizedUrlHash = hashSubmittedUrl(submittedUrl)
    const duplicate = activeByHash.get(normalizedUrlHash)
    if (duplicate?.submittedUrl === submittedUrl) {
      const duplicateId = uuid()
      intakeItems.push({
        id: duplicateId,
        submissionId: submission.id,
        submittedUrl,
        normalizedUrlHash,
        duplicateOfItemId: duplicate.id,
        downloadMode: parsed.downloadMode,
        selectedQuality: parsed.quality,
        downloadScope: parsed.downloadScope,
        status: 'DUPLICATE',
        retryable: false,
        finishedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp
      })
      firstSeen.set(submittedUrl, duplicateId)
      duplicateCount += 1
      continue
    }

    if (remainingCapacity <= 0) {
      rejectedCount += 1
      continue
    }

    const itemId = uuid()
    const jobId = uuid()
    const records = prepareQueuedIntakeItem({
      itemId,
      jobId,
      submissionId: submission.id,
      submittedUrl,
      normalizedUrlHash,
      requestedByUserId,
      timestamp,
      triggerSource: 'MANUAL',
      downloadMode: parsed.downloadMode,
      quality: parsed.quality,
      downloadScope: parsed.downloadScope
    })
    jobs.push(records.job)
    intakeItems.push(records.item)
    events.push(records.event)
    firstSeen.set(submittedUrl, itemId)
    acceptedCount += 1
    remainingCapacity -= 1
  }

  if (rawUrls.length !== acceptedCount + invalidCount + duplicateCount + rejectedCount) {
    throw new ArchiveError('INTERNAL', '归档链接提交计数不一致')
  }
  if (intakeItems.length > 0) {
    // Assign sequence values explicitly so createMany's row order is not the FIFO contract.
    const orders = await transaction.$queryRaw<Array<{ queueOrder: bigint }>>(Prisma.sql`
      SELECT nextval(pg_get_serial_sequence('archive_intake_items', 'queueOrder')) AS "queueOrder"
      FROM generate_series(1, ${intakeItems.length}::integer) AS ordinal
      ORDER BY ordinal
    `)
    if (orders.length !== intakeItems.length) throw new ArchiveError('INTERNAL', '归档收件序号分配失败')
    intakeItems.forEach((item, index) => {
      item.queueOrder = orders[index]!.queueOrder
    })
    if (jobs.length > 0) {
      // The system_jobs trigger takes this same lock before inserting a job.
      // Acquire it at the same point explicitly so Worker contention is measurable.
      dependencies.trace?.phase('creatorCatalogLock')
      await lockCreatorCatalog(transaction)
      const queuedItems = intakeItems.filter((item) => item.status === 'QUEUED')
      const proofs = await captureArchiveIntakeSourceProofs(
        transaction,
        queuedItems.map((item) => item.submittedUrl)
      )
      queuedItems.forEach((item, index) => {
        item.dedupSourceSnapshot = proofs[index]!
      })
      dependencies.trace?.phase('intakeWrite')
      await transaction.systemJob.createMany({ data: jobs })
    }
    await transaction.archiveIntakeItem.createMany({ data: intakeItems })
    const acceptedIdentities = intakeItems
      .filter((item) => item.status === 'QUEUED')
      .map((item) => identities.get(item.submittedUrl)!)
    if (acceptedIdentities.length) {
      await transaction.archiveDiscoveryDeferredItem.deleteMany({ where: { OR: acceptedIdentities } })
    }
    await writeJobEvents(transaction, events)
  }
  await transaction.archiveIntakeSubmission.update({
    where: { id: submission.id },
    data: { acceptedCount, invalidCount, duplicateCount, rejectedCount }
  })
  dependencies.trace?.phase('serialization')
  return serializeSubmission(transaction, submission.id)
}

export async function replaceArchiveIntakeItem(
  input: z.input<typeof replaceArchiveIntakeSchema>,
  requestedByUserId: string,
  dependencies: ArchiveIntakeServiceDependencies = {}
) {
  const parsed = replaceArchiveIntakeSchema.parse(input)
  const database = getDatabase(dependencies)
  const now = dependencies.now ?? (() => new Date())
  const uuid = dependencies.uuid ?? randomUUID
  const submittedUrl = parsed.url.trim()
  const replacementIdentity = validateSubmittedUrl(submittedUrl, dependencies.validateUrl)
  const requestHash = archiveRequestFingerprint({ command: 'REPLACE', itemId: parsed.itemId, url: submittedUrl })

  return database.$transaction(async (transaction) => {
    // 替换只对失败态原项目生效，并要求 URL 改变；这是“修正后重试”而非创建额外并行归档。
    await lockCreatorCatalog(transaction)
    await lockKey(
      transaction,
      ARCHIVE_UPLOADER_IDENTITY_LOCK_NAMESPACE,
      archiveUploaderIdentityLockKey(replacementIdentity.providerKey, replacementIdentity.externalId)
    )
    await lockKey(transaction, INTAKE_IDEMPOTENCY_LOCK_NAMESPACE, parsed.idempotencyKey)
    const existing = await transaction.archiveIntakeSubmission.findUnique({
      where: { idempotencyKey: parsed.idempotencyKey }
    })
    if (existing) {
      if (existing.requestHash !== requestHash || existing.requestedByUserId !== requestedByUserId) {
        throw new ArchiveError('STATE_CONFLICT', '该幂等键已绑定到不同的归档链接替换')
      }
      return serializeSubmission(transaction, existing.id)
    }

    const original = await transaction.archiveIntakeItem.findUnique({
      where: { id: parsed.itemId },
      select: {
        id: true,
        status: true,
        submittedUrl: true,
        downloadMode: true,
        selectedQuality: true,
        downloadScope: true
      }
    })
    if (!original) throw new ArchiveError('STATE_CONFLICT', '原失败收件项目不存在')
    if (original.status !== 'FAILED') {
      throw new ArchiveError('STATE_CONFLICT', `状态 ${original.status} 不允许修改并重试`)
    }
    if (original.submittedUrl === submittedUrl) {
      throw new ArchiveError('INVALID_URL', '请修改失败链接后再重试；原链接不能再次入列')
    }
    await lockKey(transaction, INTAKE_CAPACITY_LOCK_NAMESPACE, RESOLVE_QUEUE_ID)
    const timestamp = now()
    const normalizedUrlHash = hashSubmittedUrl(submittedUrl)
    const duplicate = await findActiveUrlDuplicate(transaction, submittedUrl, normalizedUrlHash)
    const activeCount = await transaction.archiveIntakeItem.count({
      where: { status: { in: [...ACTIVE_INTAKE_STATUSES] } }
    })
    const hasCapacity = activeCount < INTAKE_CAPACITY
    const submission = await transaction.archiveIntakeSubmission.create({
      data: {
        id: uuid(),
        idempotencyKey: parsed.idempotencyKey,
        requestHash,
        requestedByUserId,
        rawCount: 1,
        acceptedCount: duplicate?.submittedUrl === submittedUrl || !hasCapacity ? 0 : 1,
        duplicateCount: duplicate?.submittedUrl === submittedUrl ? 1 : 0,
        rejectedCount: duplicate?.submittedUrl === submittedUrl || hasCapacity ? 0 : 1,
        createdAt: timestamp
      }
    })

    if (duplicate?.submittedUrl === submittedUrl) {
      // 重复分支保留 lineage：duplicateOf 追踪当前系统已在排队/处理中相同链接，supersedes 指向被替换失败项。
      await createDuplicateAuditItem(transaction, {
        id: uuid(),
        submissionId: submission.id,
        submittedUrl,
        normalizedUrlHash,
        duplicateOfItemId: duplicate.id,
        supersedesItemId: original.id,
        downloadMode: original.downloadMode,
        quality: original.selectedQuality,
        downloadScope: original.downloadScope,
        timestamp
      })
    } else if (hasCapacity) {
      // 容量可用时以 RETRY 触发新解析条目，并用 supersedesItemId 串起“原失败项 -> 替代项”链路。
      await createQueuedIntakeItem(transaction, {
        itemId: uuid(),
        jobId: uuid(),
        submissionId: submission.id,
        submittedUrl,
        normalizedUrlHash,
        requestedByUserId,
        supersedesItemId: original.id,
        downloadMode: original.downloadMode,
        quality: original.selectedQuality,
        downloadScope: original.downloadScope,
        timestamp,
        triggerSource: 'RETRY'
      })
      await transaction.archiveDiscoveryDeferredItem.deleteMany({
        where: { providerKey: replacementIdentity.providerKey, externalId: replacementIdentity.externalId }
      })
    } else {
      // 容量失败只保留审计；没有可执行来源证明，后续须明确新提交。
      await createCapacityRejectedAuditItem(transaction, {
        id: uuid(),
        submissionId: submission.id,
        submittedUrl,
        normalizedUrlHash,
        supersedesItemId: original.id,
        downloadMode: original.downloadMode,
        quality: original.selectedQuality,
        downloadScope: original.downloadScope,
        timestamp
      })
    }

    return serializeSubmission(transaction, submission.id)
  })
}

function findActiveUrlDuplicate(
  transaction: Prisma.TransactionClient,
  submittedUrl: string,
  normalizedUrlHash: string
) {
  return transaction.archiveIntakeItem.findFirst({
    where: { normalizedUrlHash, status: { in: [...ACTIVE_INTAKE_STATUSES] } },
    orderBy: { queueOrder: 'asc' },
    select: { id: true, submittedUrl: true }
  })
}

async function createDuplicateAuditItem(
  transaction: Prisma.TransactionClient,
  input: {
    id: string
    submissionId: string
    submittedUrl: string
    normalizedUrlHash: string
    duplicateOfItemId: string
    supersedesItemId?: string
    downloadMode: 'AUTO' | 'MANUAL'
    quality: 'ORIGINAL' | 'DISPLAY'
    downloadScope: 'ALL' | 'FIRST_20'
    timestamp: Date
  }
) {
  return transaction.archiveIntakeItem.create({
    data: {
      id: input.id,
      submissionId: input.submissionId,
      submittedUrl: input.submittedUrl,
      normalizedUrlHash: input.normalizedUrlHash,
      downloadMode: input.downloadMode,
      selectedQuality: input.quality,
      downloadScope: input.downloadScope,
      status: 'DUPLICATE',
      duplicateOfItemId: input.duplicateOfItemId,
      supersedesItemId: input.supersedesItemId,
      finishedAt: input.timestamp,
      retryable: false,
      createdAt: input.timestamp,
      updatedAt: input.timestamp
    }
  })
}

async function createCapacityRejectedAuditItem(
  transaction: Prisma.TransactionClient,
  input: {
    id: string
    submissionId: string
    submittedUrl: string
    normalizedUrlHash: string
    supersedesItemId: string
    downloadMode: 'AUTO' | 'MANUAL'
    quality: 'ORIGINAL' | 'DISPLAY'
    downloadScope: 'ALL' | 'FIRST_20'
    timestamp: Date
  }
) {
  return transaction.archiveIntakeItem.create({
    data: {
      id: input.id,
      submissionId: input.submissionId,
      submittedUrl: input.submittedUrl,
      normalizedUrlHash: input.normalizedUrlHash,
      downloadMode: input.downloadMode,
      selectedQuality: input.quality,
      downloadScope: input.downloadScope,
      status: 'FAILED',
      supersedesItemId: input.supersedesItemId,
      finishedAt: input.timestamp,
      errorCode: 'CAPACITY_EXCEEDED',
      errorMessage: '归档收件箱活动项目已达上限；释放容量后可重试',
      retryable: false,
      createdAt: input.timestamp,
      updatedAt: input.timestamp
    }
  })
}

function prepareQueuedIntakeItem(input: {
  itemId: string
  jobId: string
  submissionId: string
  submittedUrl: string
  normalizedUrlHash: string
  requestedByUserId: string
  supersedesItemId?: string
  downloadMode: 'AUTO' | 'MANUAL'
  quality: 'ORIGINAL' | 'DISPLAY'
  downloadScope: 'ALL' | 'FIRST_20'
  timestamp: Date
  triggerSource: 'MANUAL' | 'RETRY'
}) {
  const job: Prisma.SystemJobCreateManyInput = {
    id: input.jobId,
    type: 'ARCHIVE_RESOLVE_ITEM',
    executionLane: 'ARCHIVE_RESOLVE',
    definitionVersion: ARCHIVE_COVERAGE_DEFINITION_VERSION,
    status: 'PENDING',
    triggerSource: input.triggerSource,
    requestedByUserId: input.requestedByUserId,
    idempotencyKey: `archive-intake:${input.itemId}:resolve:1`,
    payload: archiveResolveItemPayloadSchema.parse({ intakeItemId: input.itemId }),
    queuePriority: 10,
    effectivePriority: 10,
    availableAt: input.timestamp,
    maxAttempts: 3,
    progress: 0,
    message: input.triggerSource === 'RETRY' ? '等待解析修正后的归档链接...' : '等待归档解析后台任务进程...'
  }
  const item: Prisma.ArchiveIntakeItemCreateManyInput = {
    id: input.itemId,
    submissionId: input.submissionId,
    submittedUrl: input.submittedUrl,
    normalizedUrlHash: input.normalizedUrlHash,
    downloadMode: input.downloadMode,
    selectedQuality: input.quality,
    downloadScope: input.downloadScope,
    status: 'QUEUED',
    currentSystemJobId: input.jobId,
    supersedesItemId: input.supersedesItemId,
    availableAt: input.timestamp,
    createdAt: input.timestamp,
    updatedAt: input.timestamp
  }
  const event: JobEventWriteInput = {
    jobId: input.jobId,
    type: 'job.queued',
    attempt: 0,
    message: input.triggerSource === 'RETRY' ? '归档收件替代任务已加入队列' : '归档收件任务已加入队列',
    data: {
      intakeItemId: input.itemId,
      priority: 10,
      ...(input.supersedesItemId ? { supersedesItemId: input.supersedesItemId } : {})
    }
  }
  return { job, item, event }
}

async function createQueuedIntakeItem(
  transaction: Prisma.TransactionClient,
  input: Parameters<typeof prepareQueuedIntakeItem>[0]
) {
  await lockCreatorCatalog(transaction)
  const [proof] = await captureArchiveIntakeSourceProofs(transaction, [input.submittedUrl])
  const records = prepareQueuedIntakeItem(input)
  records.item.dedupSourceSnapshot = proof!
  await transaction.systemJob.create({ data: records.job })
  await transaction.archiveIntakeItem.create({ data: records.item })
  await writeJobEvent(transaction, records.event)
}

export async function listArchiveIntakeItems(
  input: z.input<typeof archiveIntakeListSchema>,
  dependencies: ArchiveIntakeServiceDependencies = {}
) {
  const parsed = archiveIntakeListSchema.parse(input)
  const database = getDatabase(dependencies)
  const now = (dependencies.now ?? (() => new Date()))()
  const cursor = !parsed.itemId && parsed.cursor ? decodeCursor(parsed.cursor, parsed.view) : null
  const statuses = statusesForView(parsed.view)
  const active = parsed.view === 'ACTIVE'
  const filters: Prisma.ArchiveIntakeItemWhereInput[] = []
  if (parsed.search) {
    filters.push({
      OR: [
        { submittedUrl: { contains: parsed.search, mode: 'insensitive' } },
        { canonicalUrl: { contains: parsed.search, mode: 'insensitive' } },
        { resolvedTitle: { contains: parsed.search, mode: 'insensitive' } },
        { externalId: { contains: parsed.search, mode: 'insensitive' } }
      ]
    })
  }
  if (cursor) {
    filters.push(
      active
        ? {
            OR: [
              { queueOrder: { gt: BigInt(cursor.sortValue) } },
              { queueOrder: BigInt(cursor.sortValue), id: { gt: cursor.id } }
            ]
          }
        : {
            OR: [
              { updatedAt: { lt: new Date(cursor.sortValue) } },
              { updatedAt: new Date(cursor.sortValue), id: { lt: cursor.id } }
            ]
          }
    )
  }
  // ACTIVE 视图直接按 queueOrder 分页，能稳定复用“按入列顺序”；非 ACTIVE 则用 updatedAt 分页匹配历史变更视图。
  const where: Prisma.ArchiveIntakeItemWhereInput = {
    ...(parsed.itemId
      ? { id: parsed.itemId }
      : {
          status: { in: statuses },
          ...(parsed.submissionId ? { submissionId: parsed.submissionId } : {}),
          ...(parsed.providerKey ? { providerKey: parsed.providerKey } : {}),
          ...(filters.length ? { AND: filters } : {})
        })
  }
  const rows = await database.archiveIntakeItem.findMany({
    where,
    orderBy: active ? [{ queueOrder: 'asc' }, { id: 'asc' }] : [{ updatedAt: 'desc' }, { id: 'desc' }],
    take: parsed.limit + 1,
    select: intakeItemWireSelect
  })
  const hasMore = rows.length > parsed.limit
  const visible = hasMore ? rows.slice(0, parsed.limit) : rows
  const last = visible.at(-1)
  const sourceFacts = await readIntakeSourceFacts(
    database,
    visible.map((item) => item.id)
  )
  return {
    items: visible.map((item) => serializeIntakeItem(item, now, sourceFacts.get(item.id))),
    nextCursor:
      hasMore && last
        ? encodeCursor(parsed.view, active ? last.queueOrder.toString() : last.updatedAt.toISOString(), last.id)
        : null
  }
}

export async function getArchiveIntakeSummary(dependencies: ArchiveIntakeServiceDependencies = {}) {
  const database = getDatabase(dependencies)
  const now = (dependencies.now ?? (() => new Date()))()
  const [groups, expiredReadyCount, current, oldest, recentFailedCount, control] = await Promise.all([
    measureArchiveReadPhase('summary.statusCounts', () =>
      database.archiveIntakeItem.groupBy({ by: ['status'], _count: { _all: true } })
    ),
    measureArchiveReadPhase('summary.expiredReadyCount', () =>
      database.archiveIntakeItem.count({ where: { status: 'READY', expiresAt: { lte: now } } })
    ),
    measureArchiveReadPhase('summary.current', () =>
      database.archiveIntakeItem.findFirst({
        where: { status: 'RESOLVING' },
        orderBy: { queueOrder: 'asc' },
        select: intakeItemWireSelect
      })
    ),
    measureArchiveReadPhase('summary.oldest', () =>
      database.archiveIntakeItem.findFirst({
        where: { status: { in: ['QUEUED', 'RETRY_WAIT'] } },
        orderBy: { queueOrder: 'asc' },
        select: { createdAt: true }
      })
    ),
    measureArchiveReadPhase('summary.recentFailedCount', () =>
      database.archiveIntakeItem.count({
        where: { status: 'FAILED', updatedAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1_000) } }
      })
    ),
    measureArchiveReadPhase('summary.control', () =>
      database.archiveResolveQueueControl.findUnique({ where: { id: RESOLVE_QUEUE_ID } })
    )
  ])
  const sourceFacts = await measureArchiveReadPhase('summary.sourceFacts', () =>
    readIntakeSourceFacts(database, current ? [current.id] : [])
  )
  return measureArchiveReadPhase('summary.serialize', () => {
    const counts = Object.fromEntries(Object.values(ArchiveIntakeStatus).map((status) => [status, 0])) as Record<
      ArchiveIntakeStatus,
      number
    >
    for (const group of groups) counts[group.status] = group._count._all
    counts.READY -= expiredReadyCount
    counts.STALE += expiredReadyCount
    const activeCount = ACTIVE_INTAKE_STATUSES.reduce((total, status) => total + counts[status], 0)
    return {
      counts,
      activeCount,
      capacity: INTAKE_CAPACITY,
      remainingCapacity: Math.max(0, INTAKE_CAPACITY - activeCount),
      queuedCount: counts.QUEUED + counts.RETRY_WAIT,
      recentFailedCount,
      oldestWaitingAt: oldest?.createdAt ?? null,
      currentItem: current ? serializeIntakeItem(current, now, sourceFacts.get(current.id)) : null,
      paused: control?.paused ?? false,
      pausedAt: control?.pausedAt ?? null
    }
  })
}

export async function setArchiveIntakePaused(
  paused: boolean,
  requestedByUserId: string,
  dependencies: ArchiveIntakeServiceDependencies = {}
) {
  const database = getDatabase(dependencies)
  const timestamp = (dependencies.now ?? (() => new Date()))()
  return database.archiveResolveQueueControl.upsert({
    where: { id: RESOLVE_QUEUE_ID },
    create: {
      id: RESOLVE_QUEUE_ID,
      paused,
      pausedAt: paused ? timestamp : null,
      pausedBy: paused ? requestedByUserId : null
    },
    update: {
      paused,
      pausedAt: paused ? timestamp : null,
      pausedBy: paused ? requestedByUserId : null
    },
    select: { paused: true, pausedAt: true, updatedAt: true }
  })
}

export async function cancelArchiveIntakeMany(
  input: z.input<typeof archiveIntakeManySchema>,
  requestedByUserId: string,
  dependencies: ArchiveIntakeServiceDependencies = {}
) {
  const parsed = archiveIntakeManySchema.parse(input)
  const database = getDatabase(dependencies)
  const now = dependencies.now ?? (() => new Date())
  return runArchiveBulkOperation(
    {
      idempotencyKey: parsed.idempotencyKey,
      requestedByUserId,
      commandType: 'CANCEL',
      targetType: 'INTAKE_ITEM',
      targetIds: parsed.itemIds
    },
    (transaction, itemId) => cancelIntakeItem(transaction, itemId, now()),
    { database, now }
  )
}

export async function retryArchiveIntakeMany(
  input: z.input<typeof archiveIntakeManySchema>,
  requestedByUserId: string,
  dependencies: ArchiveIntakeServiceDependencies = {}
) {
  const parsed = archiveIntakeManySchema.parse(input)
  const database = getDatabase(dependencies)
  const now = dependencies.now ?? (() => new Date())
  const uuid = dependencies.uuid ?? randomUUID
  return runArchiveBulkOperation(
    {
      idempotencyKey: parsed.idempotencyKey,
      requestedByUserId,
      commandType: 'RETRY',
      targetType: 'INTAKE_ITEM',
      targetIds: parsed.itemIds
    },
    (transaction, itemId) => retryIntakeItem(transaction, itemId, requestedByUserId, now(), uuid),
    { database, now },
    (transaction, itemId, error) => recoverRetryRace(transaction, itemId, error)
  )
}

async function cancelIntakeItem(
  transaction: Prisma.TransactionClient,
  itemId: string,
  timestamp: Date
): Promise<ArchiveBulkTargetResult> {
  const item = await transaction.archiveIntakeItem.findUnique({
    where: { id: itemId },
    include: { currentSystemJob: true }
  })
  if (!item) return { result: 'SKIPPED', code: 'NOT_FOUND', message: '收件项目不存在' }
  await lockCreatorCatalog(transaction)
  await lockUploaderCatalogItem(transaction, item)
  if (item.status === 'CANCELLED') return { result: 'REUSED', relatedId: item.id, message: '收件项目已取消' }
  if (!['QUEUED', 'RESOLVING', 'RETRY_WAIT', 'READY', 'STALE'].includes(item.status)) {
    return { result: 'SKIPPED', code: 'INVALID_STATE', message: `状态 ${item.status} 不允许取消` }
  }

  const running = item.status === 'RESOLVING'
  if (
    item.currentSystemJob &&
    !['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED'].includes(item.currentSystemJob.status)
  ) {
    const nextStatus = running ? 'CANCELLING' : 'CANCELLED'
    const changedJob = await transaction.systemJob.updateMany({
      where: { id: item.currentSystemJob.id, status: item.currentSystemJob.status },
      data: {
        status: nextStatus,
        cancelRequestedAt: timestamp,
        ...(running
          ? {}
          : {
              finishedAt: timestamp,
              workerId: null,
              leaseToken: null,
              leaseExpiresAt: null,
              heartbeatAt: null
            })
      }
    })
    if (changedJob.count !== 1) {
      throw new ArchiveError('STATE_CONFLICT', '解析任务状态已改变')
    }
    await writeJobEvent(transaction, {
      jobId: item.currentSystemJob.id,
      type: 'job.cancel_requested',
      level: 'WARN',
      attempt: item.currentSystemJob.attempt,
      message: '已请求取消归档收件任务'
    })
    if (!running) {
      await writeJobEvent(transaction, {
        jobId: item.currentSystemJob.id,
        type: 'job.cancelled',
        level: 'WARN',
        attempt: item.currentSystemJob.attempt,
        message: '归档收件任务在执行前已取消'
      })
    }
  }
  const changedItem = await transaction.archiveIntakeItem.updateMany({
    where: { id: item.id, status: item.status },
    data: running
      ? { cancelRequestedAt: timestamp }
      : { status: 'CANCELLED', cancelRequestedAt: timestamp, finishedAt: timestamp, retryable: false }
  })
  if (changedItem.count !== 1) throw new ArchiveError('STATE_CONFLICT', '收件项目状态已改变')
  if (!running) {
    const identityFilters: Prisma.ArchiveUploaderCatalogItemWhereInput[] = []
    if (item.providerKey && item.externalId) {
      identityFilters.push({ providerKey: item.providerKey, externalId: item.externalId })
    }
    if (item.canonicalUrl) identityFilters.push({ canonicalUrl: item.canonicalUrl })
    identityFilters.push({ canonicalUrl: item.submittedUrl })
    await transaction.archiveUploaderCatalogItem.updateMany({
      where: { OR: [{ lastIntakeItemId: item.id }, ...identityFilters] },
      data: {
        lastIntakeItemId: item.id,
        lastOutcome: 'CANCELLED',
        lastOutcomeAt: timestamp,
        lastErrorCode: 'CANCELLED',
        lastErrorMessage: '归档收件任务已取消'
      }
    })
  }
  return { result: 'APPLIED', relatedId: item.id }
}

async function retryIntakeItem(
  transaction: Prisma.TransactionClient,
  itemId: string,
  requestedByUserId: string,
  timestamp: Date,
  uuid: () => string
): Promise<ArchiveBulkTargetResult> {
  const item = await transaction.archiveIntakeItem.findUnique({
    where: { id: itemId },
    include: { currentSystemJob: true }
  })
  if (!item) return { result: 'SKIPPED', code: 'NOT_FOUND', message: '收件项目不存在' }
  const { providerKey, externalId } = archiveProviderRegistry
    .getForUrl(item.submittedUrl)
    .identifySource(item.submittedUrl)
  await lockCreatorCatalog(transaction)
  await lockUploaderCatalogItem(transaction, { ...item, providerKey, externalId })
  const retryStatus = effectiveStatus(item, timestamp)
  // READY 的过期快照在查询层已被映射为 STALE，所以重试分支需要基于快照状态判断。
  if (!['FAILED', 'CANCELLED', 'STALE'].includes(retryStatus)) {
    return { result: 'SKIPPED', code: 'INVALID_STATE', message: `状态 ${item.status} 不允许重试` }
  }
  if (retryStatus === 'FAILED' && !canManuallyRetryIntakeFailure(item)) {
    return {
      result: 'SKIPPED',
      code: 'PERMANENT_FAILURE',
      message: '该失败不可使用原链接重试，请修改链接后重新提交'
    }
  }
  if (retryStatus === 'FAILED' || retryStatus === 'CANCELLED') {
    // 重新入列会消耗全局活动容量，因此重新检查 capacity；STALE 走不到这里，避免重复写锁竞争。
    await lockKey(transaction, INTAKE_CAPACITY_LOCK_NAMESPACE, RESOLVE_QUEUE_ID)
    const activeCount = await transaction.archiveIntakeItem.count({
      where: { status: { in: [...ACTIVE_INTAKE_STATUSES] } }
    })
    if (activeCount >= INTAKE_CAPACITY) {
      return { result: 'SKIPPED', code: 'CAPACITY_EXCEEDED', message: '归档收件箱活动项目已达上限' }
    }
  }
  const activeDuplicate = await findActiveRetryDuplicate(transaction, item)
  if (activeDuplicate) {
    return {
      result: 'CONFLICT',
      relatedId: activeDuplicate.id,
      code: 'ACTIVE_DUPLICATE',
      message: '相同链接已有活动收件项目'
    }
  }

  await assertArchiveIntakeSourceProof(transaction, item.dedupSourceSnapshot, item.submittedUrl)
  const jobId = uuid()
  await transaction.systemJob.create({
    data: {
      id: jobId,
      type: 'ARCHIVE_RESOLVE_ITEM',
      executionLane: 'ARCHIVE_RESOLVE',
      definitionVersion: item.upgradeBaseRevisionId
        ? ARCHIVE_ORIGINAL_UPGRADE_DEFINITION_VERSION
        : ARCHIVE_COVERAGE_DEFINITION_VERSION,
      status: 'PENDING',
      triggerSource: 'RETRY',
      requestedByUserId,
      parentJobId: item.currentSystemJobId,
      payload: archiveResolveItemPayloadSchema.parse({ intakeItemId: item.id }),
      queuePriority: 10,
      effectivePriority: 10,
      availableAt: timestamp,
      maxAttempts: 3,
      message: '等待重新解析归档链接...'
    }
  })
  // 通过单次 SQL 原子重置重试状态与队列顺序；WHERE 限定原状态，能让并发重试天然幂等。
  const changed = await transaction.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    UPDATE "archive_intake_items"
    SET "currentSystemJobId" = ${jobId},
        "status" = 'QUEUED',
        "queueOrder" = nextval(pg_get_serial_sequence('archive_intake_items', 'queueOrder')),
        "attempts" = 0,
        "availableAt" = ${timestamp},
        "cancelRequestedAt" = NULL,
        "startedAt" = NULL,
        "finishedAt" = NULL,
        "resolutionKind" = NULL,
        "activeArchiveImportId" = NULL,
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "errorStage" = NULL,
        "retryable" = NULL,
        "updatedAt" = ${timestamp}
    WHERE "id" = ${item.id}
      AND "status" = ${item.status}::"ArchiveIntakeStatus"
    RETURNING "id"
  `)
  if (changed.length !== 1) throw new ArchiveError('STATE_CONFLICT', '收件项目状态已改变')
  await transaction.archiveDiscoveryDeferredItem.deleteMany({ where: { providerKey, externalId } })
  const identityFilters: Prisma.ArchiveUploaderCatalogItemWhereInput[] = []
  if (item.providerKey && item.externalId) {
    identityFilters.push({ providerKey: item.providerKey, externalId: item.externalId })
  }
  if (item.canonicalUrl) identityFilters.push({ canonicalUrl: item.canonicalUrl })
  identityFilters.push({ canonicalUrl: item.submittedUrl })
  await transaction.archiveUploaderCatalogItem.updateMany({
    where: { OR: [{ lastIntakeItemId: item.id }, ...identityFilters] },
    data: {
      lastIntakeItemId: item.id,
      lastOutcome: 'SUBMITTED',
      lastOutcomeAt: timestamp,
      lastErrorCode: null,
      lastErrorMessage: null
    }
  })
  await writeJobEvent(transaction, {
    jobId,
    type: 'job.queued',
    attempt: 0,
    message: '归档收件项已手动重新加入队列',
    data: { intakeItemId: item.id, retryOfJobId: item.currentSystemJobId }
  })
  return { result: 'APPLIED', relatedId: jobId }
}

async function recoverRetryRace(
  transaction: Prisma.TransactionClient,
  itemId: string,
  error: unknown
): Promise<ArchiveBulkTargetResult | null> {
  if (!isUniqueConstraintError(error)) return null
  const item = await transaction.archiveIntakeItem.findUnique({ where: { id: itemId } })
  if (!item) return null
  const activeDuplicate = await findActiveRetryDuplicate(transaction, item)
  return activeDuplicate
    ? {
        result: 'CONFLICT',
        relatedId: activeDuplicate.id,
        code: 'ACTIVE_DUPLICATE',
        message: '同一链接或作品已有活动收件项目'
      }
    : null
}

function findActiveRetryDuplicate(
  transaction: Prisma.TransactionClient,
  item: {
    id: string
    normalizedUrlHash: string
    submittedUrl: string
    providerKey: string | null
    externalId: string | null
  }
) {
  return transaction.archiveIntakeItem.findFirst({
    where: {
      id: { not: item.id },
      status: { in: [...ACTIVE_INTAKE_STATUSES] },
      OR: [
        { normalizedUrlHash: item.normalizedUrlHash, submittedUrl: item.submittedUrl },
        ...(item.providerKey && item.externalId ? [{ providerKey: item.providerKey, externalId: item.externalId }] : [])
      ]
    },
    select: { id: true }
  })
}

function serializeIntakeItem(item: IntakeItemWire, now: Date, sourceFacts?: IntakeSourceFacts) {
  const { dedupSourceSnapshot, ...wire } = item
  return {
    ...wire,
    sourceSizeBytes: sourceFacts?.sourceSizeBytes ?? null,
    pageCount: item.pageCount ?? sourceFacts?.pageCount ?? null,
    sourceIntentValid: hasArchiveIntakeSourceProof(dedupSourceSnapshot, item.submittedUrl),
    thumbnailUrl: safeThumbnailUrl(item.thumbnailUrl),
    status: effectiveStatus(item, now),
    queueOrder: item.queueOrder.toString(),
    errorMessage: archiveWireErrorMessage(item.errorCode, item.errorMessage)
  }
}

async function serializeSubmission(transaction: Prisma.TransactionClient, submissionId: string) {
  const submission = await transaction.archiveIntakeSubmission.findUniqueOrThrow({
    where: { id: submissionId },
    include: { items: { orderBy: [{ queueOrder: 'asc' }, { id: 'asc' }], select: intakeItemWireSelect } }
  })
  const now = new Date()
  const sourceFacts = await readIntakeSourceFacts(
    transaction,
    submission.items.map((item) => item.id)
  )
  return {
    id: submission.id,
    rawCount: submission.rawCount,
    acceptedCount: submission.acceptedCount,
    invalidCount: submission.invalidCount,
    duplicateCount: submission.duplicateCount,
    rejectedCount: submission.rejectedCount,
    createdAt: submission.createdAt,
    items: submission.items.map((item) => serializeIntakeItem(item, now, sourceFacts.get(item.id)))
  }
}

function effectiveStatus(item: { status: string; expiresAt: Date | null }, now: Date) {
  return item.status === 'READY' && item.expiresAt && item.expiresAt <= now ? 'STALE' : item.status
}

function statusesForView(view: z.infer<typeof archiveIntakeListSchema>['view']): ArchiveIntakeStatus[] {
  switch (view) {
    case 'ACTIVE':
      return [...ACTIVE_INTAKE_STATUSES]
    case 'FAILED':
      return ['FAILED']
    case 'ENQUEUED':
      return ['ENQUEUED']
    case 'CANCELLED':
      return ['CANCELLED', 'DUPLICATE', 'SKIPPED']
  }
}

interface IntakeCursor {
  version: 1
  view: z.infer<typeof archiveIntakeListSchema>['view']
  sortValue: string
  id: string
}

function encodeCursor(view: IntakeCursor['view'], sortValue: string, id: string) {
  return Buffer.from(JSON.stringify({ version: 1, view, sortValue, id } satisfies IntakeCursor)).toString('base64url')
}

function decodeCursor(value: string, expectedView: IntakeCursor['view']): IntakeCursor {
  // 游标解析严格校验版本和视图，防止客户端注入非法游标导致分页错位。
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as IntakeCursor
    if (
      parsed.version !== 1 ||
      parsed.view !== expectedView ||
      typeof parsed.sortValue !== 'string' ||
      typeof parsed.id !== 'string' ||
      !parsed.id
    ) {
      throw new Error('分页游标无效')
    }
    if (expectedView === 'ACTIVE') BigInt(parsed.sortValue)
    else if (Number.isNaN(new Date(parsed.sortValue).getTime())) throw new Error('分页游标日期无效')
    return parsed
  } catch (error) {
    throw new ArchiveError('INVALID_URL', '归档收件箱分页游标无效', { cause: error })
  }
}

function getDatabase(dependencies: ArchiveIntakeServiceDependencies) {
  return dependencies.database ?? (prisma as unknown as PrismaClient)
}

async function lockKey(transaction: Prisma.TransactionClient, namespace: number, value: string) {
  // 事务级 advisory lock：不占表行锁，适合“幂等键/容量/重试入口”这类全局序列化热点的轻量控制。
  await transaction.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(${namespace}::integer, hashtext(${value}::text))::text AS "lock"`
  )
}

async function lockUploaderCatalogItem(
  transaction: Prisma.TransactionClient,
  item: {
    providerKey: string | null
    externalId: string | null
    submittedUrl: string
    canonicalUrl: string | null
  }
) {
  const keys = [
    ...new Set([
      ...(item.providerKey && item.externalId
        ? [archiveUploaderIdentityLockKey(item.providerKey, item.externalId)]
        : []),
      archiveUploaderUrlLockKey(item.submittedUrl),
      ...(item.canonicalUrl ? [archiveUploaderUrlLockKey(item.canonicalUrl)] : [])
    ])
  ].sort()
  for (const key of keys) {
    await lockKey(transaction, ARCHIVE_UPLOADER_IDENTITY_LOCK_NAMESPACE, key)
  }
}

function isUniqueConstraintError(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'
}

export { ACTIVE_INTAKE_STATUSES, INTAKE_CAPACITY, INTAKE_CREATE_LIMIT, BULK_TARGET_LIMIT }
