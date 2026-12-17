import {
  hasBlockingMediaContentCancellation,
  hasUnresolvedMediaContentWrites,
  MEDIA_CONTENT_CANCELLATION_MESSAGE,
  MEDIA_CONTENT_RECOVERY_PAUSE_MESSAGE,
  MEDIA_CONTENT_RECOVERY_REQUIRED
} from './media-content-control.ts'
import { recordJobDiagnostic, closeJobDiagnosticReport } from './job-diagnostics.ts'
import { extractJobDiagnostic, sanitizeDiagnosticText, type JobDiagnostic } from '@pixishelf/job-contracts'
import { randomUUID } from 'node:crypto'
import type {
  ExecutionLane,
  JobEventLevel,
  JobProgressData,
  JobSkipReason,
  JobStatus,
  JobTriggerSource,
  JobType,
  WorkerCapability
} from '@pixishelf/job-contracts'
import {
  executionLaneForJobType,
  executionLaneSchema,
  jobProgressDataSchema,
  JOB_DEFINITION_VERSION,
  jobTypeSchema,
  jsonValueSchema,
  parseJobPayload
} from '@pixishelf/job-contracts'
import { DispatchWindowPolicy } from './dispatch-window.ts'
import { type QueueClock, systemQueueClock } from './queue-clock.ts'
import { redactSensitiveText } from './worker-health-state.ts'
import type { ExecutionProgressMutationResult, ExecutionProgressUpdate } from './execution-context.ts'

export const ARCHIVE_DOWNLOAD_LANE_RESOURCE = 'lane/archive-download'
export const ARCHIVE_RESOLVE_LANE_RESOURCE = 'lane/archive-resolve'
export const BACKGROUND_WRITER_LANE_RESOURCE = 'lane/background-writer'
/** @deprecated Use BACKGROUND_WRITER_LANE_RESOURCE. */
export const GLOBAL_BACKGROUND_WORKER_RESOURCE = BACKGROUND_WRITER_LANE_RESOURCE

export function resourceKeyForExecutionLane(lane: ExecutionLane) {
  // Lane-specific advisory/resource keys preserve the single-writer invariant
  // per lane while allowing resolver, download and writer to run together.
  return lane === 'ARCHIVE_RESOLVE'
    ? ARCHIVE_RESOLVE_LANE_RESOURCE
    : lane === 'ARCHIVE_DOWNLOAD'
      ? ARCHIVE_DOWNLOAD_LANE_RESOURCE
      : BACKGROUND_WRITER_LANE_RESOURCE
}

// Keep cooled downloads out of the priority-aging batch as well as the claim candidates.
const ARCHIVE_DOWNLOAD_COOLDOWN_PREDICATE = `(
             job."type" NOT IN ('ARCHIVE_DOWNLOAD', 'ARCHIVE_IMPORT')
             OR NOT EXISTS (
               SELECT 1
               FROM "archive_imports" AS archive_import
               JOIN "archive_provider_throttles" AS throttle ON throttle."providerKey" = archive_import."providerKey"
               WHERE archive_import."systemJobId" = job."id"
                 AND (job."type" = 'ARCHIVE_DOWNLOAD' OR archive_import."phase" = 'LEGACY')
                 AND throttle."penaltyUntil" > $1
             )
           )`

const EXECUTING_JOB_STATUSES = ['RUNNING', 'PAUSING', 'CANCELLING'] as const
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SENSITIVE_EVENT_KEY =
  /(?:apiKey|accessToken|authorization|connectionString|cookie|credential|databaseUrl|dsn|password|privateKey|secret|token)/i

export interface QueueSqlExecutor {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>
}

export interface QueueDatabase extends QueueSqlExecutor {
  $transaction<T>(
    operation: (transaction: QueueSqlExecutor) => Promise<T>,
    options?: {
      isolationLevel?: 'ReadCommitted' | 'RepeatableRead' | 'Serializable'
      maxWait?: number
      timeout?: number
    }
  ): Promise<T>
}

export interface QueueRepositoryOptions {
  clock?: QueueClock
  windowPolicy?: DispatchWindowPolicy
  leaseDurationMs?: number
  transactionMaxWaitMs?: number
  transactionTimeoutMs?: number
}

export interface QueueJobRecord {
  id: string
  type: string
  executionLane: ExecutionLane
  definitionVersion: number
  status: JobStatus
  triggerSource: JobTriggerSource
  payload: unknown
  currentDiagnosticExecutionId?: string | null
  progressData?: JobProgressData | null
  attempt: number
  maxAttempts: number
  effectivePriority: number
  availableAt: Date
  deadlineAt: Date | null
  workerId: string | null
  leaseToken: string | null
  leaseExpiresAt: Date | null
  heartbeatAt: Date | null
  startedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

export interface ClaimedJob extends QueueJobRecord {
  status: 'RUNNING'
  workerId: string
  leaseToken: string
  leaseExpiresAt: Date
  executionToken: string
}

export interface ExecutionFence {
  jobId: string
  workerId: string
  executionToken: string
  attempt: number
}

/** Monotonic wall time; API calls are not SQL statement counts. */
export interface FencedMutationTransactionTiming {
  acquisitionMs: number
  preFenceMs: number
  bodyMs: number
  postFenceMs: number
  commitFinalizationMs: number
  wallMs: number
  fenceReadCalls: 4
}

/** Emitted once after a successful commit; rolled-back attempts are excluded. */
export type FencedMutationTransactionObserver = (timing: FencedMutationTransactionTiming) => void

export interface RecoveredExecution {
  jobId: string
  previousWorkerId: string | null
  attempt: number
  status: 'RETRY_WAIT' | 'FAILED' | 'PAUSED' | 'CANCELLED'
}

export interface CompleteExecutionInput extends ExecutionFence {
  result?: unknown
  message?: string | null
}

export interface FailExecutionInput extends ExecutionFence {
  diagnostic?: JobDiagnostic | undefined
  errorCode: string
  error: string
  message?: string | null
}

export interface RetryExecutionInput extends ExecutionFence {
  diagnostic?: JobDiagnostic | undefined
  availableAt: Date
  errorCode: string
  error: string
  message?: string | null
}

export interface SkipExecutionInput extends ExecutionFence {
  reason: JobSkipReason
  message?: string | null
}

export interface CancelExecutionInput extends ExecutionFence {
  message?: string | null
}

export interface ProgressExecutionInput extends ExecutionFence {
  progress: number
  stage?: string | null
  message?: string | null
  data?: unknown
  progressData?: JobProgressData | null
  level?: JobEventLevel
}

export interface RequestCancellationResult {
  jobId: string
  status: 'CANCELLING' | 'CANCELLED'
}

export interface EnqueueChildInput {
  type: JobType
  definitionVersion?: number
  payload?: unknown
  queuePriority?: number
  effectivePriority?: number
  availableAt?: Date
  deadlineAt?: Date | null
  idempotencyKey?: string
  maxAttempts?: number
}

export interface EnqueuedChildJob {
  id: string
  created: boolean
}

export interface ExecutionControlState {
  status: 'RUNNING' | 'PAUSING' | 'CANCELLING'
  cancelRequestedAt: Date | null
  pauseRequestedAt: Date | null
}

export interface TransactionBoundCompleteInput {
  result?: unknown
  message?: string | null
}

export interface TransactionBoundFailInput {
  diagnosticComplete?: boolean | undefined
  diagnostic?: JobDiagnostic | undefined
  errorCode: string
  error: string
  message?: string | null
}

export interface TransactionBoundRetryInput extends TransactionBoundFailInput {
  availableAt: Date
  preserveAttempt?: boolean
  /** Treat availableAt as the earliest eligibility time, clamped to finalization time. */
  schedulingYield?: boolean
}

export interface TransactionBoundSkipInput {
  reason: JobSkipReason
  message?: string | null
}

export interface TransactionBoundPauseInput {
  reason: 'USER_REQUESTED' | 'ACTION_REQUIRED'
  message?: string | null
  data?: unknown
}

export interface FencedExecutionTransaction<TTransaction extends QueueSqlExecutor = QueueSqlExecutor> {
  transaction: TTransaction
  executionStatus: 'RUNNING' | 'PAUSING' | 'CANCELLING'
  controlStatus: 'CONTINUE' | 'PAUSE_REQUESTED' | 'CANCEL_REQUESTED'
  complete(input?: TransactionBoundCompleteInput): Promise<void>
  fail(input: TransactionBoundFailInput): Promise<void>
  retry(input: TransactionBoundRetryInput): Promise<void>
  skip(input: TransactionBoundSkipInput): Promise<void>
  cancel(message?: string | null): Promise<void>
  pause(input: TransactionBoundPauseInput): Promise<void>
  release(message?: string | null): Promise<void>
}

interface JobResourceLeaseRow {
  ownerJobId: string
  workerId: string
  leaseToken: string
  expiresAt: Date
}

interface ExecutingJobRow {
  id: string
  type: string
  status: 'RUNNING' | 'PAUSING' | 'CANCELLING'
  workerId: string | null
  leaseToken: string | null
  leaseExpiresAt: Date | null
  attempt: number
  maxAttempts: number
  cancelRequestedAt: Date | null
}

interface OwnedJobTransition {
  diagnosticComplete?: boolean | undefined
  diagnostic?: JobDiagnostic | undefined
  status: 'PENDING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'RETRY_WAIT' | 'SKIPPED' | 'CANCELLED'
  eventType: string
  eventLevel: 'INFO' | 'WARN' | 'ERROR'
  message: string
  assignments: string
  values: unknown[]
  extraPredicate?: string
  eventData?: Record<string, unknown>
  schedulingYield?: boolean | undefined
}

export class JobExecutionFenceError extends Error {
  readonly code = 'JOB_EXECUTION_FENCE_LOST'

  constructor(jobId: string) {
    super(`Execution ownership was lost for job ${jobId}`)
    this.name = 'JobExecutionFenceError'
  }
}

export class PostgresQueueRepository {
  private readonly clock: QueueClock
  private readonly windowPolicy: DispatchWindowPolicy
  private readonly leaseDurationMs: number
  private readonly transactionMaxWaitMs: number
  private readonly transactionTimeoutMs: number

  constructor(
    private readonly database: QueueDatabase,
    options: QueueRepositoryOptions = {}
  ) {
    this.clock = options.clock ?? systemQueueClock
    this.windowPolicy = options.windowPolicy ?? new DispatchWindowPolicy()
    this.leaseDurationMs = options.leaseDurationMs ?? 60_000
    this.transactionMaxWaitMs = options.transactionMaxWaitMs ?? 5_000
    this.transactionTimeoutMs = options.transactionTimeoutMs ?? 30_000

    if (!Number.isSafeInteger(this.leaseDurationMs) || this.leaseDurationMs <= 0) {
      throw new Error('leaseDurationMs must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.transactionMaxWaitMs) || this.transactionMaxWaitMs <= 0) {
      throw new Error('transactionMaxWaitMs must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.transactionTimeoutMs) || this.transactionTimeoutMs <= 0) {
      throw new Error('transactionTimeoutMs must be a positive safe integer')
    }
    if (this.transactionTimeoutMs >= this.leaseDurationMs) {
      throw new Error('transactionTimeoutMs must be less than leaseDurationMs')
    }
  }

  async claim(workerId: string, supportedCapabilities: readonly WorkerCapability[]): Promise<ClaimedJob | null>
  async claim(
    workerId: string,
    executionLane: ExecutionLane,
    supportedCapabilities: readonly WorkerCapability[]
  ): Promise<ClaimedJob | null>
  async claim(
    workerId: string,
    executionLaneOrCapabilities: ExecutionLane | readonly WorkerCapability[],
    capabilitiesInput?: readonly WorkerCapability[]
  ): Promise<ClaimedJob | null> {
    assertWorkerId(workerId)
    const supportedCapabilities = Array.isArray(executionLaneOrCapabilities)
      ? executionLaneOrCapabilities
      : (capabilitiesInput ?? [])
    const capabilityLane = executionLaneFromCapabilities(supportedCapabilities)
    const executionLane = Array.isArray(executionLaneOrCapabilities)
      ? capabilityLane
      : executionLaneSchema.parse(executionLaneOrCapabilities)
    if (supportedCapabilities.length > 0 && capabilityLane !== executionLane) {
      throw new Error(`Queue claim capabilities belong to ${capabilityLane}, not ${executionLane}`)
    }
    const laneCapabilities = supportedCapabilities.filter((capability) => capability.executionLane === executionLane)
    if (laneCapabilities.length === 0) {
      return null
    }
    const resourceKey = resourceKeyForExecutionLane(executionLane)
    const now = this.clock.now()

    return this.runTransaction(async (transaction) => {
      await this.acquireDispatcherTransactionLock(transaction, executionLane)
      await this.recoverExpiredExecutionInTransaction(transaction, now, executionLane)
      await this.skipExpiredScheduledJobsInTransaction(transaction, now)

      if (executionLane === 'ARCHIVE_RESOLVE') {
        const controls = await transaction.$queryRawUnsafe<Array<{ paused: boolean }>>(
          `SELECT "paused"
           FROM "archive_resolve_queue_control"
           WHERE "id" = 'archive-resolve'
           LIMIT 1
           FOR SHARE`
        )
        if (controls[0]?.paused) return null
      }

      const activeExecutions = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT "id"
         FROM "system_jobs"
         WHERE "executionLane" = $1::"JobExecutionLane"
           AND "status" IN ('RUNNING', 'PAUSING', 'CANCELLING')
         ORDER BY "startedAt" ASC NULLS FIRST, "createdAt" ASC
         LIMIT 1
         FOR UPDATE`,
        executionLane
      )
      if (activeExecutions.length > 0) {
        return null
      }

      const activeLeases = await transaction.$queryRawUnsafe<JobResourceLeaseRow[]>(
        `SELECT
           "ownerJobId",
           "workerId",
           "leaseToken"::text AS "leaseToken",
           "expiresAt"
         FROM "job_resource_leases"
         WHERE "resourceKey" = $1
           AND "expiresAt" > $2
         LIMIT 1
         FOR UPDATE`,
        resourceKey,
        now
      )
      if (activeLeases.length > 0) {
        return null
      }

      await transaction.$executeRawUnsafe(
        `DELETE FROM "job_resource_leases"
         WHERE "resourceKey" = $1
           AND "expiresAt" <= $2`,
        resourceKey,
        now
      )

      const automaticWindowOpen = this.windowPolicy.isAutomaticWindowOpen(now)
      await this.ageEligibleCandidatesInTransaction(
        transaction,
        now,
        automaticWindowOpen,
        executionLane,
        laneCapabilities
      )
      // 避免 ARCHIVE_IMPORT 的 cleanup 意图在 claim 环节被“热抢”后长期占道，先在此 transaction 过滤掉待清理的入库任务，给 maintenance 通道让路。
      const candidates = await transaction.$queryRawUnsafe<Array<{ id: string; status: JobStatus }>>(
        `SELECT job."id", job."status"
         FROM "system_jobs" AS job
         WHERE "definitionVersion" > 0
           AND job."executionLane" = $4::"JobExecutionLane"
           AND EXISTS (
             SELECT 1
             FROM jsonb_array_elements($3::jsonb) AS capability
             WHERE capability->>'jobType' = job."type"
               AND capability->>'executionLane' = job."executionLane"::text
               AND job."definitionVersion" IN (
                 SELECT jsonb_array_elements_text(capability->'definitionVersions')::integer
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM "system_jobs" AS batch
             WHERE batch."id" = job."parentJobId"
               AND batch."type" = 'ARCHIVE_DISCOVERY_BATCH_SCAN'
               AND (batch."status" IN ('PAUSED', 'PAUSING', 'CANCELLING', 'CANCELLED', 'FAILED', 'COMPLETED')
                 OR COALESCE(batch."result"->>'control', 'RUN') <> 'RUN')
           )
           AND "attempt" < "maxAttempts"
           AND "cancelRequestedAt" IS NULL
           AND ${ARCHIVE_DOWNLOAD_COOLDOWN_PREDICATE}
           AND (
             job."type" NOT IN ('ARCHIVE_IMPORT', 'ARCHIVE_DOWNLOAD', 'ARCHIVE_PUBLISH')
             OR NOT EXISTS (
               SELECT 1
               FROM "archive_imports" AS archive_import
               WHERE archive_import."systemJobId" = job."id"
                 AND archive_import."cleanupRequestedAt" IS NOT NULL
             )
           )
           AND (
             "status" = 'PENDING'
             OR (
               "status" = 'RETRY_WAIT'
               AND "availableAt" <= $1
             )
           )
           AND "availableAt" <= $1
           AND ("deadlineAt" IS NULL OR "deadlineAt" > $1)
           AND (
             (
               (
                 "triggerSource" = 'MANUAL'
                 OR ("triggerSource" = 'RETRY' AND "deadlineAt" IS NULL)
               )
               AND "effectivePriority" BETWEEN 0 AND 99
             )
             OR (
               "triggerSource" = 'SYSTEM'
               AND "deadlineAt" IS NULL
               AND "effectivePriority" BETWEEN 100 AND 999
             )
             OR (
               $2::boolean
               AND "triggerSource" NOT IN ('MANUAL', 'RETRY', 'LEGACY')
               AND "effectivePriority" BETWEEN 100 AND 999
             )
           )
         ORDER BY
           CASE WHEN job."executionLane" = 'ARCHIVE_RESOLVE' THEN (
             SELECT intake."queueOrder"
             FROM "archive_intake_items" AS intake
             WHERE intake."currentSystemJobId" = job."id"
           ) END ASC NULLS LAST,
           job."effectivePriority" ASC, job."availableAt" ASC, job."createdAt" ASC, job."id" ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        now,
        automaticWindowOpen,
        toJsonParameter(laneCapabilities),
        executionLane
      )
      const candidate = candidates[0]
      if (!candidate) {
        return null
      }

      const executionToken = randomUUID()
      const currentDiagnosticExecutionId = randomUUID()
      const leaseExpiresAt = new Date(now.getTime() + this.leaseDurationMs)
      const claimedRows = await transaction.$queryRawUnsafe<QueueJobRecord[]>(
        `UPDATE "system_jobs"
         SET
           "status" = 'RUNNING',
           "workerId" = $2,
           "leaseToken" = $3::uuid,
           "currentDiagnosticExecutionId" = $7::uuid,
           "leaseExpiresAt" = $4,
           "heartbeatAt" = $1,
           "attempt" = "attempt" + 1,
           "startedAt" = COALESCE("startedAt", $1),
           "lastAttemptStartedAt" = $1,
           "finishedAt" = NULL,
           "errorCode" = NULL,
           "error" = NULL,
           "skipReason" = NULL,
           "skippedAt" = NULL,
           "updatedAt" = $1
         WHERE "id" = $5
           AND "status" = $6::"JobStatus"
           AND "definitionVersion" > 0
         RETURNING
           "id", "type", "executionLane", "definitionVersion", "status", "triggerSource", "payload",
           "progressData",
           "attempt", "maxAttempts", "effectivePriority", "availableAt", "deadlineAt",
           "workerId", "leaseToken"::text AS "leaseToken", "leaseExpiresAt", "heartbeatAt",
           "startedAt", "createdAt", "updatedAt"`,
        now,
        workerId,
        executionToken,
        leaseExpiresAt,
        candidate.id,
        candidate.status,
        currentDiagnosticExecutionId
      )
      const claimed = claimedRows[0]
      if (!claimed) {
        // 若候选在 UPDATE 前已被其他 worker 接管，返回 null；领取逻辑采用同一行双重校验，executor 中的二次 intent 乐观锁会处理剩余竞态。
        return null
      }

      await transaction.$executeRawUnsafe(
        `INSERT INTO "job_resource_leases" (
           "resourceKey", "ownerJobId", "workerId", "leaseToken",
           "expiresAt", "heartbeatAt", "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, $4::uuid, $5, $6, $6, $6)`,
        resourceKey,
        claimed.id,
        workerId,
        executionToken,
        leaseExpiresAt,
        now
      )
      await this.insertEvent(transaction, {
        jobId: claimed.id,
        type: 'job.claimed',
        level: 'INFO',
        attempt: claimed.attempt,
        workerId,
        message: 'Job claimed by Central Dispatcher',
        data: { executionLane, leaseExpiresAt: leaseExpiresAt.toISOString() },
        now
      })

      return {
        ...claimed,
        currentDiagnosticExecutionId,
        status: 'RUNNING',
        workerId,
        leaseToken: executionToken,
        leaseExpiresAt,
        executionToken
      }
    })
  }

  async heartbeat(fence: ExecutionFence): Promise<Date> {
    assertFence(fence)
    const now = this.clock.now()
    const leaseExpiresAt = new Date(now.getTime() + this.leaseDurationMs)

    await this.runTransaction(async (transaction) => {
      const leaseRows = await transaction.$queryRawUnsafe<Array<{ resourceKey: string }>>(
        `UPDATE "job_resource_leases"
         SET "expiresAt" = $4, "heartbeatAt" = $5, "updatedAt" = $5
         WHERE "ownerJobId" = $1
           AND "workerId" = $2
           AND "leaseToken" = $3::uuid
           AND "expiresAt" > $5
         RETURNING "resourceKey"`,
        fence.jobId,
        fence.workerId,
        fence.executionToken,
        leaseExpiresAt,
        now
      )
      if (leaseRows.length !== 1) {
        throw new JobExecutionFenceError(fence.jobId)
      }

      const jobRows = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "system_jobs"
         SET "leaseExpiresAt" = $5, "heartbeatAt" = $6, "updatedAt" = $6
         WHERE "id" = $1
           AND "workerId" = $2
           AND "leaseToken" = $3::uuid
           AND "attempt" = $4
           AND "status" IN ('RUNNING', 'PAUSING', 'CANCELLING')
           AND "leaseExpiresAt" > $6
         RETURNING "id"`,
        fence.jobId,
        fence.workerId,
        fence.executionToken,
        fence.attempt,
        leaseExpiresAt,
        now
      )
      if (jobRows.length !== 1) {
        throw new JobExecutionFenceError(fence.jobId)
      }
    })

    return leaseExpiresAt
  }

  async updateProgress(input: ProgressExecutionInput): Promise<void> {
    // The job row and its event are deliberately written in one fenced
    // transaction: a stale lease must not publish either half of a progress
    // checkpoint that a reconnecting client could later treat as authoritative.
    assertFence(input)
    validateProgressUpdate(input)

    const now = this.clock.now()
    await this.runTransaction(async (transaction) => {
      const ownedExecution = await this.lockOwnedExecution(transaction, input, now)
      const stageChanged = input.stage !== undefined && input.stage !== ownedExecution.stage
      const rows = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "system_jobs"
         SET
           "progress" = $6,
           "stage" = CASE WHEN $7::boolean THEN $8 ELSE "stage" END,
           "message" = CASE WHEN $9::boolean THEN $10 ELSE "message" END,
           "progressData" = CASE WHEN $11::boolean THEN $12::jsonb ELSE "progressData" END,
           "updatedAt" = $5
         WHERE "id" = $1
           AND "workerId" = $2
           AND "leaseToken" = $3::uuid
           AND "attempt" = $4
           AND "status" IN ('RUNNING', 'PAUSING', 'CANCELLING')
           AND "leaseExpiresAt" > $5
         RETURNING "id"`,
        input.jobId,
        input.workerId,
        input.executionToken,
        input.attempt,
        now,
        input.progress,
        input.stage !== undefined,
        input.stage ?? null,
        input.message !== undefined,
        input.message ?? null,
        input.progressData !== undefined,
        input.progressData === null ? null : toJsonParameter(input.progressData)
      )
      if (rows.length !== 1) {
        throw new JobExecutionFenceError(input.jobId)
      }

      await this.insertEvent(transaction, {
        jobId: input.jobId,
        type: stageChanged ? 'job.stage_changed' : 'job.progress',
        level: input.level ?? 'INFO',
        attempt: input.attempt,
        workerId: input.workerId,
        ...(input.stage === undefined ? {} : { stage: input.stage }),
        progress: input.progress,
        message: input.message ?? null,
        data: {
          progress: input.progress,
          ...(input.stage === undefined ? {} : { stage: input.stage }),
          ...(input.progressData === undefined ? {} : { progressData: input.progressData }),
          ...(input.data === undefined ? {} : { data: input.data })
        },
        now
      })
    })
  }

  async enqueueChild(parentFence: ExecutionFence, input: EnqueueChildInput): Promise<EnqueuedChildJob> {
    assertFence(parentFence)
    const type = jobTypeSchema.parse(input.type)
    if (['ARTWORK_DEDUP_SCAN', 'ARTWORK_DEDUP_MAINTENANCE'].includes(type)) throw new Error('Artwork detection must be created through its domain service')
    const executionLane = executionLaneForJobType(type)
    const definitionVersion = input.definitionVersion ?? JOB_DEFINITION_VERSION
    const queuePriority = input.queuePriority ?? 100
    const effectivePriority = input.effectivePriority ?? queuePriority
    const maxAttempts = input.maxAttempts ?? 3
    if (!Number.isInteger(definitionVersion) || definitionVersion <= 0) {
      throw new Error('Child definitionVersion must be a positive integer')
    }
    if (
      !Number.isInteger(queuePriority) ||
      !Number.isInteger(effectivePriority) ||
      queuePriority < 100 ||
      queuePriority > 999 ||
      effectivePriority < 100 ||
      effectivePriority > 999
    ) {
      throw new Error('SYSTEM child queuePriority and effectivePriority must be in the 100-999 band')
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
      throw new Error('Child maxAttempts must be a positive integer')
    }
    if (input.idempotencyKey && input.idempotencyKey.length > 180) {
      throw new Error('Child idempotencyKey cannot exceed 180 characters')
    }

    const now = this.clock.now()
    const availableAt = input.availableAt ?? now
    if (
      input.deadlineAt &&
      (input.deadlineAt.getTime() <= now.getTime() || input.deadlineAt.getTime() <= availableAt.getTime())
    ) {
      throw new Error('Child deadlineAt must be later than both now and availableAt')
    }
    const normalizedPayload =
      definitionVersion === JOB_DEFINITION_VERSION
        ? parseJobPayload(type, input.payload ?? {})
        : jsonValueSchema.parse(input.payload ?? {})
    const childId = randomUUID()
    return this.runTransaction(async (transaction) => {
      // A parent that is pausing or cancelling must stop expanding its batch immediately.
      await this.lockRunningExecution(transaction, parentFence, now)
      const insertedRows = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
        `INSERT INTO "system_jobs" (
           "id", "type", "executionLane", "definitionVersion", "status", "triggerSource", "idempotencyKey",
           "payload", "parentJobId", "queuePriority", "effectivePriority", "availableAt",
           "deadlineAt", "maxAttempts", "createdAt", "updatedAt"
         ) VALUES (
           $1, $2, $3::"JobExecutionLane", $4, 'PENDING', 'SYSTEM', $5,
           $6::jsonb, $7, $8, $9, $10,
           $11, $12, $13, $13
         )
         ON CONFLICT ("idempotencyKey") DO NOTHING
         RETURNING "id"`,
        childId,
        type,
        executionLane,
        definitionVersion,
        input.idempotencyKey ?? null,
        toJsonParameter(normalizedPayload),
        parentFence.jobId,
        queuePriority,
        effectivePriority,
        availableAt,
        input.deadlineAt ?? null,
        maxAttempts,
        now
      )
      const inserted = insertedRows[0]
      if (inserted) {
        await this.insertEvent(transaction, {
          jobId: inserted.id,
          type: 'job.queued',
          level: 'INFO',
          attempt: 0,
          workerId: parentFence.workerId,
          message: `Child job queued by ${parentFence.jobId}`,
          data: { parentJobId: parentFence.jobId },
          now
        })
        return { id: inserted.id, created: true }
      }

      if (!input.idempotencyKey) {
        throw new Error('Child insert did not return a row without an idempotency key')
      }
      const existingRows = await transaction.$queryRawUnsafe<
        Array<{
          id: string
          type: string
          executionLane: ExecutionLane
          definitionVersion: number
          parentJobId: string | null
          payloadMatches: boolean
          deadlineMatches: boolean
          availableMatches: boolean
          queuePriority: number
          effectivePriority: number
          maxAttempts: number
        }>
      >(
        `SELECT
           "id", "type", "executionLane", "definitionVersion", "parentJobId",
           "payload" IS NOT DISTINCT FROM $2::jsonb AS "payloadMatches",
           "deadlineAt" IS NOT DISTINCT FROM $3 AS "deadlineMatches",
           (NOT $4::boolean OR "availableAt" IS NOT DISTINCT FROM $5) AS "availableMatches",
           "queuePriority", "effectivePriority", "maxAttempts"
         FROM "system_jobs"
         WHERE "idempotencyKey" = $1
         LIMIT 1`,
        input.idempotencyKey,
        toJsonParameter(normalizedPayload),
        input.deadlineAt ?? null,
        input.availableAt !== undefined,
        input.availableAt ?? null
      )
      const existing = existingRows[0]
      if (!existing) {
        throw new Error('Unable to resolve idempotent child job')
      }
      if (
        existing.type !== type ||
        existing.executionLane !== executionLane ||
        existing.definitionVersion !== definitionVersion ||
        existing.parentJobId !== parentFence.jobId ||
        !existing.payloadMatches ||
        !existing.deadlineMatches ||
        !existing.availableMatches ||
        existing.queuePriority !== queuePriority ||
        existing.effectivePriority !== effectivePriority ||
        existing.maxAttempts !== maxAttempts
      ) {
        throw new Error(
          `Child idempotency key ${input.idempotencyKey} conflicts with different job definition, payload, schedule, attempts, or parent semantics`
        )
      }
      return { id: existing.id, created: false }
    })
  }

  async readExecutionControl(fence: ExecutionFence): Promise<ExecutionControlState> {
    assertFence(fence)
    const now = this.clock.now()
    return this.runTransaction(async (transaction) => {
      await this.lockOwnedExecution(transaction, fence, now)
      const rows = await transaction.$queryRawUnsafe<ExecutionControlState[]>(
        `SELECT "status", "cancelRequestedAt", "pauseRequestedAt"
         FROM "system_jobs"
         WHERE "id" = $1
           AND "workerId" = $2
           AND "leaseToken" = $3::uuid
           AND "attempt" = $4
         LIMIT 1`,
        fence.jobId,
        fence.workerId,
        fence.executionToken,
        fence.attempt
      )
      const row = rows[0]
      if (!row) {
        throw new JobExecutionFenceError(fence.jobId)
      }
      return row
    })
  }

  async complete(input: CompleteExecutionInput): Promise<void> {
    await this.transitionOwnedJob(input, {
      status: 'COMPLETED',
      eventType: 'job.completed',
      eventLevel: 'INFO',
      message: input.message ?? 'Job completed',
      assignments: `"progress" = 100,
                    "result" = $6::jsonb,
                    "errorCode" = NULL,
                    "error" = NULL`,
      values: [toJsonParameter(input.result)],
      extraPredicate: `AND "status" = 'RUNNING'`
    })
  }

  async fail(input: FailExecutionInput): Promise<void> {
    await this.transitionOwnedJob(input, {
      status: 'FAILED',
      diagnostic: input.diagnostic ?? extractJobDiagnostic(input.error, { code: input.errorCode }),
      eventType: 'job.failed',
      eventLevel: 'ERROR',
      message: input.message ?? 'Job failed',
      assignments: `"errorCode" = $6,
                    "error" = $7`,
      values: [truncate(input.errorCode, 80), sanitizeError(input.error)],
      extraPredicate: `AND "status" = 'RUNNING'`
    })
  }

  async retry(input: RetryExecutionInput): Promise<void> {
    const now = this.clock.now()
    if (input.availableAt.getTime() < now.getTime()) {
      throw new Error('Retry availableAt cannot be earlier than the current queue clock')
    }

    await this.transitionOwnedJob(input, {
      status: 'RETRY_WAIT',
      diagnostic: input.diagnostic ?? extractJobDiagnostic(input.error, { code: input.errorCode }),
      eventType: 'job.retry_scheduled',
      eventLevel: 'WARN',
      message: input.message ?? 'Job retry scheduled',
      assignments: `"availableAt" = $6,
                    "errorCode" = $7,
                    "error" = $8`,
      values: [input.availableAt, truncate(input.errorCode, 80), sanitizeError(input.error)],
      extraPredicate: `AND "status" = 'RUNNING' AND "attempt" < "maxAttempts"`,
      eventData: { availableAt: input.availableAt.toISOString() }
    })
  }

  async skip(input: SkipExecutionInput): Promise<void> {
    await this.transitionOwnedJob(input, {
      status: 'SKIPPED',
      eventType: 'job.skipped',
      eventLevel: 'WARN',
      message: input.message ?? `Job skipped: ${input.reason}`,
      assignments: `"skipReason" = $6::"JobSkipReason",
                    "skippedAt" = $5`,
      values: [input.reason],
      extraPredicate: `AND "status" = 'RUNNING'`,
      eventData: { reason: input.reason }
    })
  }

  async cancel(input: CancelExecutionInput): Promise<void> {
    await this.transitionOwnedJob(input, {
      status: 'CANCELLED',
      eventType: 'job.cancelled',
      eventLevel: 'WARN',
      message: input.message ?? 'Job cancelled',
      assignments: `"cancelRequestedAt" = COALESCE("cancelRequestedAt", $5)`,
      values: []
    })
  }

  async pause(input: CancelExecutionInput): Promise<void> {
    await this.transitionOwnedJob(input, {
      status: 'PAUSED',
      eventType: 'job.paused',
      eventLevel: 'INFO',
      message: input.message ?? 'Job paused',
      assignments: `"pauseRequestedAt" = COALESCE("pauseRequestedAt", $5)`,
      values: [],
      extraPredicate: `AND "status" = 'PAUSING'`
    })
  }

  async release(input: CancelExecutionInput): Promise<void> {
    await this.transitionOwnedJob(input, {
      status: 'PENDING',
      eventType: 'job.retry_scheduled',
      eventLevel: 'INFO',
      message: input.message ?? 'Worker shutdown released job without a business failure',
      assignments: `"availableAt" = $5,
                    "maxAttempts" = GREATEST("maxAttempts", "attempt" + 1),
                    "errorCode" = NULL,
                    "error" = NULL`,
      values: [],
      extraPredicate: `AND "status" = 'RUNNING'`,
      eventData: { reason: 'WORKER_SHUTDOWN_RELEASE' }
    })
  }

  async requestCancellation(jobId: string): Promise<RequestCancellationResult | null> {
    if (!jobId) {
      throw new Error('jobId is required')
    }
    const now = this.clock.now()

    return this.runTransaction(async (transaction) => {
      const domainRows = await transaction.$queryRawUnsafe<Array<{type:string}>>('SELECT type FROM system_jobs WHERE id=$1', jobId)
      if (['ARTWORK_DEDUP_SCAN', 'ARTWORK_DEDUP_MAINTENANCE'].includes(domainRows[0]?.type ?? '')) throw new Error('Artwork detection must be controlled through its domain service')
      if (await hasBlockingMediaContentCancellation(transaction, jobId)) {
        throw Object.assign(new Error(MEDIA_CONTENT_CANCELLATION_MESSAGE), { code: MEDIA_CONTENT_RECOVERY_REQUIRED })
      }
      const rows = await transaction.$queryRawUnsafe<
        Array<{ id: string; status: 'CANCELLING' | 'CANCELLED'; attempt: number; workerId: string | null }>
      >(
        `UPDATE "system_jobs"
         SET
           "status" = CASE
             WHEN "status" IN ('PENDING', 'RETRY_WAIT', 'PAUSED') THEN 'CANCELLED'::"JobStatus"
             ELSE 'CANCELLING'::"JobStatus"
           END,
           "cancelRequestedAt" = COALESCE("cancelRequestedAt", $2),
           "finishedAt" = CASE
             WHEN "status" IN ('PENDING', 'RETRY_WAIT', 'PAUSED') THEN $2
             ELSE "finishedAt"
           END,
           "workerId" = CASE
             WHEN "status" IN ('PENDING', 'RETRY_WAIT', 'PAUSED') THEN NULL
             ELSE "workerId"
           END,
           "leaseToken" = CASE
             WHEN "status" IN ('PENDING', 'RETRY_WAIT', 'PAUSED') THEN NULL
             ELSE "leaseToken"
           END,
           "leaseExpiresAt" = CASE
             WHEN "status" IN ('PENDING', 'RETRY_WAIT', 'PAUSED') THEN NULL
             ELSE "leaseExpiresAt"
           END,
           "updatedAt" = $2
         WHERE "id" = $1
           AND "status" IN ('PENDING', 'RETRY_WAIT', 'PAUSED', 'RUNNING', 'PAUSING')
         RETURNING "id", "status", "attempt", "workerId"`,
        jobId,
        now
      )
      const row = rows[0]
      if (!row) {
        return null
      }

      if (row.status === 'CANCELLED') {
        await transaction.$executeRawUnsafe(
          `DELETE FROM "job_resource_leases"
           WHERE "ownerJobId" = $1`,
          jobId
        )
      }

      await this.insertEvent(transaction, {
        jobId,
        type: row.status === 'CANCELLED' ? 'job.cancelled' : 'job.cancel_requested',
        level: 'WARN',
        attempt: row.attempt,
        workerId: row.workerId,
        message: row.status === 'CANCELLED' ? 'Queued job cancelled' : 'Job cancellation requested',
        data: null,
        now
      })
      return { jobId, status: row.status }
    })
  }

  async withFencedExecutionTransaction<TTransaction extends QueueSqlExecutor = QueueSqlExecutor, TResult = void>(
    fence: ExecutionFence,
    operation: (scope: FencedExecutionTransaction<TTransaction>) => Promise<TResult>
  ): Promise<TResult> {
    assertFence(fence)

    return this.runTransaction(async (transaction) => {
      const executionStatus = (await this.lockOwnedExecution(transaction, fence, this.clock.now())).status
      // The first SELECT may have waited for a concurrent controller while its
      // timestamp parameter aged. Revalidate after both lease/job rows are ours
      // so an execution whose lease expired while waiting never enters domain code.
      await this.lockOwnedExecution(transaction, fence, this.clock.now())
      const finalization: { calls: number; intent: OwnedJobTransition | null } = { calls: 0, intent: null }

      const finalize = async (transition: OwnedJobTransition): Promise<void> => {
        finalization.calls += 1
        if (finalization.calls > 1) {
          throw new Error(`Execution ${fence.jobId} was already finalized in this transaction`)
        }
        // Record intent only. The terminal transition is deliberately delayed
        // until after the callback so no domain write can happen after release.
        finalization.intent = transition
      }

      const result = await operation({
        transaction: transaction as TTransaction,
        executionStatus,
        controlStatus:
          executionStatus === 'CANCELLING'
            ? 'CANCEL_REQUESTED'
            : executionStatus === 'PAUSING'
              ? 'PAUSE_REQUESTED'
              : 'CONTINUE',
        complete: (input = {}) =>
          finalize({
            status: 'COMPLETED',
            eventType: 'job.completed',
            eventLevel: 'INFO',
            message: input.message ?? 'Job completed',
            assignments: `"progress" = 100,
                          "result" = $6::jsonb,
                          "errorCode" = NULL,
                          "error" = NULL`,
            values: [toJsonParameter(input.result)],
            extraPredicate: `AND "status" = 'RUNNING'`
          }),
        fail: (input) =>
          finalize({
            status: 'FAILED',
            diagnosticComplete: input.diagnosticComplete,
            diagnostic: input.diagnostic ?? extractJobDiagnostic(input.error, { code: input.errorCode }),
            eventType: 'job.failed',
            eventLevel: 'ERROR',
            message: input.message ?? 'Job failed',
            assignments: `"errorCode" = $6,
                          "error" = $7`,
            values: [truncate(input.errorCode, 80), sanitizeError(input.error)],
            extraPredicate: `AND "status" = 'RUNNING'`
          }),
        retry: (input) => {
          if (!input.schedulingYield && input.availableAt.getTime() < this.clock.now().getTime()) {
            throw new Error('Retry availableAt cannot be earlier than the current queue clock')
          }
          if (input.schedulingYield && !input.preserveAttempt) {
            throw new Error('Scheduling yield must preserve the current attempt')
          }
          return finalize({
            status: 'RETRY_WAIT',
            schedulingYield: input.schedulingYield,
            diagnostic: input.schedulingYield
              ? undefined
              : (input.diagnostic ?? extractJobDiagnostic(input.error, { code: input.errorCode })),
            eventType: 'job.retry_scheduled',
            eventLevel: input.schedulingYield ? 'INFO' : 'WARN',
            message: input.message ?? 'Job retry scheduled',
            assignments: `"availableAt" = $6,
                          "errorCode" = ${input.schedulingYield ? 'NULL' : '$7'},
                          "error" = ${input.schedulingYield ? 'NULL' : '$8'}${input.preserveAttempt ? ',\n                          "attempt" = "attempt" - 1' : ''}`,
            values: input.schedulingYield
              ? [input.availableAt]
              : [input.availableAt, truncate(input.errorCode, 80), sanitizeError(input.error)],
            extraPredicate: input.preserveAttempt
              ? `AND "status" = 'RUNNING' AND "attempt" > 0`
              : `AND "status" = 'RUNNING' AND "attempt" < "maxAttempts"`,
            eventData: {
              availableAt: input.availableAt.toISOString(),
              ...(input.preserveAttempt ? { attemptPreserved: true } : {}),
              ...(input.schedulingYield ? { reason: 'SCHEDULING_YIELD' } : {})
            }
          })
        },
        skip: (input) =>
          finalize({
            status: 'SKIPPED',
            eventType: 'job.skipped',
            eventLevel: 'WARN',
            message: input.message ?? `Job skipped: ${input.reason}`,
            assignments: `"skipReason" = $6::"JobSkipReason",
                          "skippedAt" = $5`,
            values: [input.reason],
            extraPredicate: `AND "status" = 'RUNNING'`,
            eventData: { reason: input.reason }
          }),
        cancel: (message) =>
          finalize({
            status: 'CANCELLED',
            eventType: 'job.cancelled',
            eventLevel: 'WARN',
            message: message ?? 'Job cancelled',
            assignments: `"cancelRequestedAt" = COALESCE("cancelRequestedAt", $5)`,
            values: [],
            extraPredicate: `AND "status" IN ('RUNNING', 'CANCELLING')`
          }),
        pause: (input) => {
          if (!input || !['USER_REQUESTED', 'ACTION_REQUIRED'].includes(input.reason)) {
            throw new Error('Transaction-bound pause requires a supported reason')
          }
          return finalize({
            status: 'PAUSED',
            eventType: 'job.paused',
            eventLevel: 'INFO',
            message: input.message ?? 'Job paused',
            assignments: `"pauseRequestedAt" = CASE
                            WHEN "status" = 'PAUSING' THEN COALESCE("pauseRequestedAt", $5)
                            ELSE "pauseRequestedAt"
                          END`,
            values: [],
            extraPredicate: `AND "status" IN ('RUNNING', 'PAUSING')`,
            eventData: {
              reason: input.reason,
              ...(input.data === undefined ? {} : { data: input.data })
            }
          })
        },
        release: (message) =>
          finalize({
            status: 'PENDING',
            eventType: 'job.retry_scheduled',
            eventLevel: 'INFO',
            message: message ?? 'Worker shutdown released job without a business failure',
            assignments: `"availableAt" = $5,
                          "maxAttempts" = GREATEST("maxAttempts", "attempt" + 1),
                          "errorCode" = NULL,
                          "error" = NULL`,
            values: [],
            extraPredicate: `AND "status" = 'RUNNING'`,
            eventData: { reason: 'WORKER_SHUTDOWN_RELEASE' }
          })
      })

      const terminalIntent = finalization.intent
      if (finalization.calls !== 1 || !terminalIntent) {
        throw new Error(`Fenced transaction for job ${fence.jobId} must call exactly one terminal finalizer`)
      }
      const finalizedAt = this.clock.now()
      if (
        terminalIntent.status === 'RETRY_WAIT' &&
        terminalIntent.values[0] instanceof Date &&
        terminalIntent.values[0].getTime() < finalizedAt.getTime()
      ) {
        if (!terminalIntent.schedulingYield) {
          throw new Error('Retry availableAt cannot be earlier than the current queue clock')
        }
        // Immediate yields remain eligible even when domain work advances the
        // clock after the executor chooses availableAt. Add no retry cooldown.
        terminalIntent.values[0] = finalizedAt
        terminalIntent.eventData = { ...terminalIntent.eventData, availableAt: finalizedAt.toISOString() }
      }
      // Recheck at the actual commit boundary. A stale or controlled execution
      // rolls back both the preceding domain mutations and the terminal intent.
      await this.lockOwnedExecution(transaction, fence, finalizedAt)
      await this.transitionOwnedJobInTransaction(transaction, fence, finalizedAt, terminalIntent)
      return result
    })
  }

  async withFencedMutationTransaction<TTransaction extends QueueSqlExecutor = QueueSqlExecutor, TResult = void>(
    fence: ExecutionFence,
    operation: (transaction: TTransaction) => Promise<TResult>,
    observeTiming?: FencedMutationTransactionObserver
  ): Promise<TResult> {
    assertFence(fence)
    const started = observeTiming ? performance.now() : 0
    let acquired = 0
    let preFenceCompleted = 0
    let bodyCompleted = 0
    let postFenceCompleted = 0
    const result = await this.runTransaction(async (transaction) => {
      if (observeTiming) acquired = performance.now()
      await this.lockRunningExecution(transaction, fence, this.clock.now())
      if (observeTiming) preFenceCompleted = performance.now()
      const result = await operation(transaction as TTransaction)
      if (observeTiming) bodyCompleted = performance.now()
      // Recheck at the commit boundary so a transaction that accidentally runs
      // beyond its lease cannot publish a stale checkpoint.
      await this.lockRunningExecution(transaction, fence, this.clock.now())
      if (observeTiming) postFenceCompleted = performance.now()
      return result
    })
    if (observeTiming) {
      const committed = performance.now()
      try {
        observeTiming({
          acquisitionMs: acquired - started,
          preFenceMs: preFenceCompleted - acquired,
          bodyMs: bodyCompleted - preFenceCompleted,
          postFenceMs: postFenceCompleted - bodyCompleted,
          commitFinalizationMs: committed - postFenceCompleted,
          wallMs: committed - started,
          fenceReadCalls: 4
        })
      } catch {
        // A telemetry callback cannot make an already committed mutation appear
        // rolled back and cause its caller to replay domain effects.
      }
    }
    return result
  }

  async withFencedProgressTransaction<TTransaction extends QueueSqlExecutor = QueueSqlExecutor, TResult = void>(
    fence: ExecutionFence,
    operation: (transaction: TTransaction) => Promise<ExecutionProgressMutationResult<TResult>>
  ): Promise<ExecutionProgressMutationResult<TResult>> {
    // This is the durable recovery boundary for a domain micro-batch. The
    // lease is checked before and at commit; one transaction then publishes
    // domain rows, the SystemJob aggregate, and the replayable event together.
    assertFence(fence)
    return this.runTransaction(async (transaction) => {
      await this.lockRunningExecution(transaction, fence, this.clock.now())
      const checkpoint = await operation(transaction as TTransaction)
      validateProgressUpdate(checkpoint.update)
      const now = this.clock.now()
      const ownedExecution = await this.lockRunningExecution(transaction, fence, now)
      const progress = Math.max(ownedExecution.progress, checkpoint.update.progress)
      const stageChanged = checkpoint.update.stage !== undefined && checkpoint.update.stage !== ownedExecution.stage
      const rows = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
        `UPDATE "system_jobs"
         SET
           "progress" = $6,
           "stage" = CASE WHEN $7::boolean THEN $8 ELSE "stage" END,
           "message" = CASE WHEN $9::boolean THEN $10 ELSE "message" END,
           "progressData" = $11::jsonb,
           "updatedAt" = $5
         WHERE "id" = $1
           AND "workerId" = $2
           AND "leaseToken" = $3::uuid
           AND "attempt" = $4
           AND "status" = 'RUNNING'
           AND "leaseExpiresAt" > $5
         RETURNING "id"`,
        fence.jobId,
        fence.workerId,
        fence.executionToken,
        fence.attempt,
        now,
        progress,
        checkpoint.update.stage !== undefined,
        checkpoint.update.stage ?? null,
        checkpoint.update.message !== undefined,
        checkpoint.update.message ?? null,
        toJsonParameter(checkpoint.update.progressData)
      )
      if (rows.length !== 1) throw new JobExecutionFenceError(fence.jobId)
      const persistedUpdate = { ...checkpoint.update, progress }
      await this.insertEvent(transaction, {
        jobId: fence.jobId,
        type: stageChanged ? 'job.stage_changed' : 'job.progress',
        level: checkpoint.update.level ?? 'INFO',
        attempt: fence.attempt,
        workerId: fence.workerId,
        ...(checkpoint.update.stage === undefined ? {} : { stage: checkpoint.update.stage }),
        progress,
        message: checkpoint.update.message ?? null,
        data: {
          progress,
          ...(checkpoint.update.stage === undefined ? {} : { stage: checkpoint.update.stage }),
          progressData: checkpoint.update.progressData,
          ...(checkpoint.update.data === undefined ? {} : { data: checkpoint.update.data })
        },
        now
      })
      return { ...checkpoint, update: persistedUpdate }
    })
  }

  async recoverExpiredExecution(
    executionLaneInput: ExecutionLane = 'BACKGROUND_WRITER'
  ): Promise<RecoveredExecution | null> {
    const executionLane = executionLaneSchema.parse(executionLaneInput)
    const now = this.clock.now()
    return this.runTransaction(async (transaction) => {
      await this.acquireDispatcherTransactionLock(transaction, executionLane)
      return this.recoverExpiredExecutionInTransaction(transaction, now, executionLane)
    })
  }

  async skipExpiredScheduledJobs(): Promise<string[]> {
    const now = this.clock.now()
    return this.runTransaction(async (transaction) => {
      await this.acquireDispatcherTransactionLock(transaction, 'BACKGROUND_WRITER')
      return this.skipExpiredScheduledJobsInTransaction(transaction, now)
    })
  }

  private async transitionOwnedJob(input: ExecutionFence, transition: OwnedJobTransition): Promise<void> {
    assertFence(input)
    const now = this.clock.now()

    await this.runTransaction(async (transaction) => {
      await this.lockOwnedExecution(transaction, input, now)
      await this.transitionOwnedJobInTransaction(transaction, input, now, transition)
    })
  }

  private async transitionOwnedJobInTransaction(
    transaction: QueueSqlExecutor,
    input: ExecutionFence,
    now: Date,
    transition: OwnedJobTransition
  ): Promise<void> {
    const offsetValues = transition.values
    const messageParameter = `$${6 + offsetValues.length}`
    const persistedMessage = sanitizeDiagnosticText(transition.message, 4_096)
    const updatedRows = await transaction.$queryRawUnsafe<
      Array<{ id: string; attempt: number; currentDiagnosticExecutionId?: string | null }>
    >(
      `UPDATE "system_jobs"
       SET
         "status" = '${transition.status}',
         "finishedAt" = CASE
           WHEN '${transition.status}' IN ('COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED') THEN $5
           ELSE NULL
         END,
         "workerId" = NULL,
         "leaseToken" = NULL,
         "leaseExpiresAt" = NULL,
         "heartbeatAt" = $5,
         "updatedAt" = $5,
         ${transition.assignments},
         "message" = ${messageParameter}
       WHERE "id" = $1
         AND "workerId" = $2
         AND "leaseToken" = $3::uuid
         AND "attempt" = $4
         AND "status" IN ('RUNNING', 'PAUSING', 'CANCELLING')
         AND "leaseExpiresAt" > $5
         ${transition.extraPredicate ?? ''}
       RETURNING "id", "attempt", "currentDiagnosticExecutionId"`,
      input.jobId,
      input.workerId,
      input.executionToken,
      input.attempt,
      now,
      ...offsetValues,
      persistedMessage
    )
    if (updatedRows.length !== 1) {
      throw new JobExecutionFenceError(input.jobId)
    }

    if (transition.diagnostic) {
      await recordJobDiagnostic(
        transaction,
        input.jobId,
        { key: 'task:failure', scope: 'TASK' },
        now,
        transition.diagnostic
      )
    }
    await closeJobDiagnosticReport(
      transaction,
      input.jobId,
      transition.status,
      now,
      transition.diagnosticComplete ?? ['COMPLETED', 'FAILED', 'RETRY_WAIT'].includes(transition.status)
    )

    const deleted = await transaction.$executeRawUnsafe(
      `DELETE FROM "job_resource_leases"
       WHERE "ownerJobId" = $1
         AND "workerId" = $2
         AND "leaseToken" = $3::uuid`,
      input.jobId,
      input.workerId,
      input.executionToken
    )
    if (deleted !== 1) {
      throw new JobExecutionFenceError(input.jobId)
    }

    await this.insertEvent(transaction, {
      jobId: input.jobId,
      type: transition.eventType,
      level: transition.eventLevel,
      attempt: input.attempt,
      workerId: input.workerId,
      message: persistedMessage,
      data:
        transition.diagnostic && updatedRows[0]?.currentDiagnosticExecutionId
          ? {
              ...(typeof transition.eventData === 'object' && transition.eventData !== null
                ? transition.eventData
                : {}),
              diagnosticReportId: updatedRows[0].currentDiagnosticExecutionId
            }
          : (transition.eventData ?? null),
      now
    })
  }

  private async lockOwnedExecution(
    transaction: QueueSqlExecutor,
    input: ExecutionFence,
    now: Date
  ): Promise<{ status: 'RUNNING' | 'PAUSING' | 'CANCELLING'; stage: string | null; progress: number }> {
    const leaseRows = await transaction.$queryRawUnsafe<Array<{ resourceKey: string }>>(
      `SELECT "resourceKey"
       FROM "job_resource_leases"
       WHERE "ownerJobId" = $1
         AND "workerId" = $2
         AND "leaseToken" = $3::uuid
         AND "expiresAt" > $4
       LIMIT 1
       FOR UPDATE`,
      input.jobId,
      input.workerId,
      input.executionToken,
      now
    )
    if (leaseRows.length !== 1) {
      throw new JobExecutionFenceError(input.jobId)
    }

    const jobRows = await transaction.$queryRawUnsafe<
      Array<{ id: string; status: 'RUNNING' | 'PAUSING' | 'CANCELLING'; stage: string | null; progress: number }>
    >(
      `SELECT "id", "status", "stage", "progress"
       FROM "system_jobs"
       WHERE "id" = $1
         AND "workerId" = $2
         AND "leaseToken" = $3::uuid
         AND "attempt" = $4
         AND "status" IN ('RUNNING', 'PAUSING', 'CANCELLING')
         AND "leaseExpiresAt" > $5
       LIMIT 1
       FOR UPDATE`,
      input.jobId,
      input.workerId,
      input.executionToken,
      input.attempt,
      now
    )
    if (jobRows.length !== 1) {
      throw new JobExecutionFenceError(input.jobId)
    }
    return jobRows[0]!
  }

  private async lockRunningExecution(
    transaction: QueueSqlExecutor,
    input: ExecutionFence,
    now: Date
  ): Promise<{ status: 'RUNNING'; stage: string | null; progress: number }> {
    const execution = await this.lockOwnedExecution(transaction, input, now)
    if (execution.status !== 'RUNNING') {
      throw new JobExecutionFenceError(input.jobId)
    }
    return execution as { status: 'RUNNING'; stage: string | null; progress: number }
  }

  private async recoverExpiredExecutionInTransaction(
    transaction: QueueSqlExecutor,
    now: Date,
    executionLane: ExecutionLane
  ): Promise<RecoveredExecution | null> {
    // Recovery examines the lane lease and its executing job under the same
    // transaction lock; a stale lease must not reclaim a newer execution.
    const resourceKey = resourceKeyForExecutionLane(executionLane)
    const leases = await transaction.$queryRawUnsafe<JobResourceLeaseRow[]>(
      `SELECT
         "ownerJobId",
         "workerId",
         "leaseToken"::text AS "leaseToken",
         "expiresAt"
       FROM "job_resource_leases"
       WHERE "resourceKey" = $1
       LIMIT 1
       FOR UPDATE`,
      resourceKey
    )
    const lease = leases[0]

    const executingJobs = await transaction.$queryRawUnsafe<ExecutingJobRow[]>(
      `SELECT
         "id", "type", "status", "workerId", "leaseToken"::text AS "leaseToken",
         "leaseExpiresAt", "attempt", "maxAttempts", "cancelRequestedAt"
       FROM "system_jobs"
       WHERE "definitionVersion" > 0
         AND "executionLane" = $1::"JobExecutionLane"
         AND "status" IN ('RUNNING', 'PAUSING', 'CANCELLING')
       ORDER BY "startedAt" ASC NULLS FIRST, "createdAt" ASC
       LIMIT 1
       FOR UPDATE`,
      executionLane
    )
    const executingJob = executingJobs[0]

    if (!executingJob) {
      if (lease && lease.expiresAt.getTime() <= now.getTime()) {
        const ownerRows = await transaction.$queryRawUnsafe<Array<{ id: string; attempt: number }>>(
          `SELECT "id", "attempt"
           FROM "system_jobs"
           WHERE "id" = $1
           LIMIT 1`,
          lease.ownerJobId
        )
        await transaction.$executeRawUnsafe(
          `DELETE FROM "job_resource_leases"
           WHERE "resourceKey" = $1
             AND "leaseToken" = $2::uuid`,
          resourceKey,
          lease.leaseToken
        )
        const owner = ownerRows[0]
        if (owner) {
          await this.insertEvent(transaction, {
            jobId: owner.id,
            type: 'worker.lease_recovered',
            level: 'WARN',
            attempt: owner.attempt,
            workerId: lease.workerId,
            message: 'Removed an expired orphan lane lease',
            data: { cleanupOnly: true, executionLane },
            now
          })
        }
      }
      return null
    }

    const jobLeaseExpired =
      executingJob.leaseExpiresAt === null || executingJob.leaseExpiresAt.getTime() <= now.getTime()
    const resourceLeaseMatches =
      lease?.ownerJobId === executingJob.id &&
      lease.workerId === executingJob.workerId &&
      lease.leaseToken === executingJob.leaseToken
    const resourceLeaseExpired = !lease || lease.expiresAt.getTime() <= now.getTime()

    if (!jobLeaseExpired || (resourceLeaseMatches && !resourceLeaseExpired)) {
      return null
    }
    if (lease && !resourceLeaseExpired && !resourceLeaseMatches) {
      return null
    }

    const cancellationNeedsRecovery =
      executingJob.status === 'CANCELLING' && (await hasUnresolvedMediaContentWrites(transaction, executingJob.id))
    const recoveredStatus =
      executingJob.status === 'CANCELLING'
        ? cancellationNeedsRecovery
          ? ('PAUSED' as const)
          : ('CANCELLED' as const)
        : executingJob.status === 'PAUSING'
          ? ('PAUSED' as const)
          : executingJob.attempt < executingJob.maxAttempts
            ? ('RETRY_WAIT' as const)
            : ('FAILED' as const)
    const updatedRows = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE "system_jobs"
       SET
         "status" = $6::"JobStatus",
         "availableAt" = CASE WHEN $6 = 'RETRY_WAIT' THEN $5 ELSE "availableAt" END,
         "finishedAt" = CASE WHEN $6 IN ('FAILED', 'CANCELLED') THEN $5 ELSE NULL END,
         "workerId" = NULL,
         "leaseToken" = NULL,
         "leaseExpiresAt" = NULL,
         "heartbeatAt" = $5,
         "maxAttempts" = CASE WHEN $8 THEN GREATEST("maxAttempts", "attempt" + 1) ELSE "maxAttempts" END,
         "cancelRequestedAt" = CASE WHEN $8 THEN NULL ELSE "cancelRequestedAt" END,
         "message" = CASE WHEN $8 THEN $9 ELSE "message" END,
         "errorCode" = CASE
           WHEN $8 THEN $10
           WHEN $6 IN ('RETRY_WAIT', 'FAILED') THEN 'WORKER_LEASE_EXPIRED'
           ELSE NULL
         END,
         "error" = CASE
           WHEN $8 THEN $9
           WHEN $6 IN ('RETRY_WAIT', 'FAILED')
             THEN 'The previous worker execution lease expired before completion.'
           ELSE NULL
         END,
         "updatedAt" = $5
       WHERE "id" = $1
         AND "workerId" IS NOT DISTINCT FROM $2
         AND "leaseToken" IS NOT DISTINCT FROM $3::uuid
         AND "attempt" = $4
         AND "status" = $7::"JobStatus"
         AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= $5)
       RETURNING "id"`,
      executingJob.id,
      executingJob.workerId,
      executingJob.leaseToken,
      executingJob.attempt,
      now,
      recoveredStatus,
      executingJob.status,
      cancellationNeedsRecovery,
      MEDIA_CONTENT_RECOVERY_PAUSE_MESSAGE,
      MEDIA_CONTENT_RECOVERY_REQUIRED
    )
    if (updatedRows.length !== 1) {
      return null
    }

    if (recoveredStatus === 'FAILED' || recoveredStatus === 'RETRY_WAIT') {
      await recordJobDiagnostic(
        transaction,
        executingJob.id,
        { key: 'task:lease-expired', code: 'WORKER_LEASE_EXPIRED', message: 'Worker 执行租约过期，未确认执行完成。' },
        now
      )
    }
    await closeJobDiagnosticReport(transaction, executingJob.id, recoveredStatus, now, false)

    if (executionLane === 'ARCHIVE_RESOLVE') {
      const intakeStatus =
        recoveredStatus === 'CANCELLED' ? 'CANCELLED' : recoveredStatus === 'FAILED' ? 'FAILED' : 'RETRY_WAIT'
      await transaction.$executeRawUnsafe(
        `UPDATE "archive_intake_items"
         SET "status" = $2::"ArchiveIntakeStatus",
             "queueOrder" = CASE
               WHEN $2 = 'RETRY_WAIT'
                 THEN nextval(pg_get_serial_sequence('archive_intake_items', 'queueOrder'))
               ELSE "queueOrder"
             END,
             "availableAt" = CASE WHEN $2 = 'RETRY_WAIT' THEN $3 ELSE "availableAt" END,
             "finishedAt" = CASE WHEN $2 IN ('FAILED', 'CANCELLED') THEN $3 ELSE NULL END,
             "errorCode" = CASE
               WHEN $2 IN ('RETRY_WAIT', 'FAILED') THEN 'WORKER_LEASE_EXPIRED'
               ELSE "errorCode"
             END,
             "errorMessage" = CASE
               WHEN $2 IN ('RETRY_WAIT', 'FAILED') THEN 'The resolver worker lease expired before completion.'
               ELSE "errorMessage"
             END,
             "retryable" = CASE WHEN $2 IN ('RETRY_WAIT', 'FAILED') THEN true ELSE "retryable" END,
             "updatedAt" = $3
         WHERE "currentSystemJobId" = $1
           AND "status" IN ('QUEUED', 'RESOLVING')`,
        executingJob.id,
        intakeStatus,
        now
      )

      if (executingJob.type === 'ARCHIVE_UPLOADER_SCAN' || executingJob.type === 'ARCHIVE_SEARCH_SCAN') {
        const scanStatus =
          recoveredStatus === 'RETRY_WAIT'
            ? 'RETRY_WAIT'
            : recoveredStatus === 'FAILED'
              ? 'FAILED'
              : recoveredStatus === 'PAUSED'
                ? 'PAUSED'
                : 'CANCELLED'
        await transaction.$executeRawUnsafe(
          `WITH recovered_scan AS (
             UPDATE "archive_uploader_scan_runs"
             SET "status" = $2::"ArchiveUploaderScanRunStatus",
                 "finishedAt" = CASE WHEN $2 IN ('FAILED', 'CANCELLED') THEN $3 ELSE NULL END,
                 "errorCode" = CASE
                   WHEN $2 IN ('RETRY_WAIT', 'FAILED') THEN 'WORKER_LEASE_EXPIRED'
                   WHEN $2 = 'CANCELLED' THEN 'CANCELLED'
                   ELSE "errorCode"
                 END,
                 "errorMessage" = CASE
                   WHEN $2 IN ('RETRY_WAIT', 'FAILED') THEN 'The uploader scan worker lease expired before completion.'
                   WHEN $2 = 'CANCELLED' THEN 'Uploader scan cancelled'
                   ELSE "errorMessage"
                 END,
                 "updatedAt" = $3
             WHERE "systemJobId" = $1
               AND "status" IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'PAUSED')
             RETURNING "sourceId", "id", "errorCode", "errorMessage"
           )
           UPDATE "archive_uploader_sources" AS source
           SET "lastRunId" = recovered_scan."id",
               "lastErrorCode" = recovered_scan."errorCode",
               "lastErrorMessage" = recovered_scan."errorMessage",
               "updatedAt" = $3
           FROM recovered_scan
           WHERE source."id" = recovered_scan."sourceId"`,
          executingJob.id,
          scanStatus,
          now
        )
      }
    }

    if (['ARCHIVE_IMPORT', 'ARCHIVE_DOWNLOAD', 'ARCHIVE_PUBLISH'].includes(executingJob.type)) {
      await transaction.$executeRawUnsafe(
        `UPDATE "archive_import_items" AS item
         SET "status" = 'PENDING'::"ArchiveImportItemStatus",
             "startedAt" = NULL,
             "finishedAt" = NULL,
             "updatedAt" = $2
         FROM "archive_imports" AS archive_import
         WHERE archive_import."systemJobId" = $1
           AND item."archiveImportId" = archive_import."id"
           AND item."status" = 'DOWNLOADING'::"ArchiveImportItemStatus"`,
        executingJob.id,
        now
      )
      const archiveImportStatus =
        recoveredStatus === 'RETRY_WAIT'
          ? 'PENDING'
          : recoveredStatus === 'FAILED'
            ? 'FAILED'
            : recoveredStatus === 'PAUSED'
              ? 'PAUSED'
              : 'CANCELLED'
      await transaction.$executeRawUnsafe(
        `UPDATE "archive_imports" AS archive_import
         SET "status" = $2::"ArchiveImportStatus",
             "completedItems" = item_counts."completedItems",
             "failedItems" = item_counts."failedItems",
             "finishedAt" = CASE WHEN $2 IN ('FAILED', 'CANCELLED') THEN $3 ELSE NULL END,
             "retainUntil" = CASE
               WHEN $2 = 'FAILED' AND item_counts."completedItems" > 0 THEN $3 + INTERVAL '30 days'
               WHEN $2 IN ('FAILED', 'CANCELLED') THEN $3 + INTERVAL '7 days'
               ELSE NULL
             END,
             "errorCode" = CASE
               WHEN $2 IN ('PENDING', 'FAILED') THEN 'WORKER_LEASE_EXPIRED'
               WHEN $2 = 'CANCELLED' THEN 'CANCELLED'
               ELSE archive_import."errorCode"
             END,
             "errorMessage" = CASE
               WHEN $2 IN ('PENDING', 'FAILED') THEN 'The archive worker lease expired before completion.'
               WHEN $2 = 'CANCELLED' THEN 'Archive import cancelled'
               ELSE archive_import."errorMessage"
             END,
             "updatedAt" = $3
         FROM (
           SELECT
             candidate."id",
             COUNT(item."id") FILTER (WHERE item."status" = 'COMPLETED')::integer AS "completedItems",
             COUNT(item."id") FILTER (WHERE item."status" = 'FAILED')::integer AS "failedItems"
           FROM "archive_imports" AS candidate
           LEFT JOIN "archive_import_items" AS item ON item."archiveImportId" = candidate."id"
           WHERE candidate."systemJobId" = $1
           GROUP BY candidate."id"
         ) AS item_counts
         WHERE archive_import."id" = item_counts."id"
           AND archive_import."systemJobId" = $1
           AND archive_import."status" IN ('PENDING', 'RUNNING', 'CANCELLING')`,
        executingJob.id,
        archiveImportStatus,
        now
      )
    }

    if (lease) {
      await transaction.$executeRawUnsafe(
        `DELETE FROM "job_resource_leases"
         WHERE "resourceKey" = $1
           AND "leaseToken" = $2::uuid`,
        resourceKey,
        lease.leaseToken
      )
    }
    await this.insertEvent(transaction, {
      jobId: executingJob.id,
      type: 'worker.lease_recovered',
      level: 'WARN',
      attempt: executingJob.attempt,
      workerId: executingJob.workerId,
      message: `Expired worker lease recovered to ${recoveredStatus}`,
      data: { executionLane, recoveredStatus },
      now
    })
    const lifecycleEvent =
      recoveredStatus === 'CANCELLED'
        ? { type: 'job.cancelled', level: 'WARN' as const, message: 'Cancellation confirmed after worker lease expiry' }
        : recoveredStatus === 'PAUSED'
          ? { type: 'job.paused', level: 'INFO' as const, message: 'Pause confirmed after worker lease expiry' }
          : recoveredStatus === 'RETRY_WAIT'
            ? {
                type: 'job.retry_scheduled',
                level: 'WARN' as const,
                message: 'Retry scheduled after worker lease expiry'
              }
            : { type: 'job.failed', level: 'ERROR' as const, message: 'Job failed after final worker lease expired' }
    await this.insertEvent(transaction, {
      jobId: executingJob.id,
      type: lifecycleEvent.type,
      level: lifecycleEvent.level,
      attempt: executingJob.attempt,
      workerId: executingJob.workerId,
      message: cancellationNeedsRecovery ? MEDIA_CONTENT_RECOVERY_PAUSE_MESSAGE : lifecycleEvent.message,
      data: cancellationNeedsRecovery
        ? {
            reason: 'ACTION_REQUIRED',
            code: MEDIA_CONTENT_RECOVERY_REQUIRED,
            previousCancelRequestedAt: executingJob.cancelRequestedAt?.toISOString() ?? null,
            cause: 'WORKER_LEASE_EXPIRED_WITH_UNRESOLVED_MEDIA_WRITE'
          }
        : { reason: 'WORKER_LEASE_EXPIRED' },
      now
    })

    return {
      jobId: executingJob.id,
      previousWorkerId: executingJob.workerId,
      attempt: executingJob.attempt,
      status: recoveredStatus
    }
  }

  private async skipExpiredScheduledJobsInTransaction(transaction: QueueSqlExecutor, now: Date): Promise<string[]> {
    const localTime = this.windowPolicy.localTime(now)
    const hasTodaysWindowEnded = localTime.hour >= this.windowPolicy.endHour
    const skippedRows = await transaction.$queryRawUnsafe<Array<{ id: string }>>(
      `WITH skipped AS (
         UPDATE "system_jobs"
         SET
           "status" = 'SKIPPED',
           "skipReason" = 'WINDOW_EXPIRED',
           "skippedAt" = $1,
           "finishedAt" = $1,
           "message" = 'Scheduled execution window expired before claim',
           "workerId" = NULL,
           "leaseToken" = NULL,
           "leaseExpiresAt" = NULL,
           "updatedAt" = $1
         WHERE "definitionVersion" > 0
           AND "status" IN ('PENDING', 'RETRY_WAIT')
           AND "triggerSource" <> 'MANUAL'
           AND "effectivePriority" BETWEEN 100 AND 999
           AND (
             ("deadlineAt" IS NOT NULL AND "deadlineAt" <= $1)
             OR (
               "triggerSource" = 'SCHEDULE'
               AND "scheduledForDate" IS NOT NULL
               AND (
                 "scheduledForDate" < $2
                 OR ("scheduledForDate" = $2 AND $3::boolean)
               )
             )
           )
         RETURNING "id", "attempt"
       ), inserted_events AS (
         INSERT INTO "system_job_events" (
           "jobId", "type", "level", "attempt", "message", "data", "createdAt"
         )
         SELECT
           "id", 'job.skipped', 'WARN', "attempt",
           'Scheduled execution window expired before claim',
           '{"reason":"WINDOW_EXPIRED"}'::jsonb,
           $1
         FROM skipped
         RETURNING "jobId"
       )
       SELECT "jobId" AS "id" FROM inserted_events ORDER BY "jobId"`,
      now,
      localTime.date,
      hasTodaysWindowEnded
    )

    return skippedRows.map(({ id }) => id)
  }

  private async ageEligibleCandidatesInTransaction(
    transaction: QueueSqlExecutor,
    now: Date,
    automaticWindowOpen: boolean,
    executionLane: ExecutionLane,
    supportedCapabilities: readonly WorkerCapability[]
  ): Promise<void> {
    await transaction.$executeRawUnsafe(
      `WITH eligible AS (
         SELECT
           "id",
           CASE WHEN "type" IN ('ARTWORK_DEDUP_SCAN','ARTWORK_DEDUP_MAINTENANCE') THEN 900 ELSE GREATEST(
             CASE
               WHEN "triggerSource" IN ('MANUAL', 'RETRY') THEN 0
               ELSE 100
             END,
             "queuePriority" - FLOOR(
               GREATEST(0, EXTRACT(EPOCH FROM ($1 - "createdAt"))) / 1800
             )::integer
           ) END AS "agedPriority",
           "availableAt",
           "createdAt"
         FROM "system_jobs" AS job
         WHERE "definitionVersion" > 0
           AND "executionLane" = $4::"JobExecutionLane"
           AND EXISTS (
             SELECT 1
             FROM jsonb_array_elements($3::jsonb) AS capability
             WHERE capability->>'jobType' = job."type"
               AND capability->>'executionLane' = job."executionLane"::text
               AND job."definitionVersion" IN (
                 SELECT jsonb_array_elements_text(capability->'definitionVersions')::integer
               )
           )
           AND ${ARCHIVE_DOWNLOAD_COOLDOWN_PREDICATE}
           AND (
             "status" = 'PENDING'
             OR (
               "status" = 'RETRY_WAIT'
               AND "availableAt" <= $1
             )
           )
           AND "availableAt" <= $1
           AND ("deadlineAt" IS NULL OR "deadlineAt" > $1)
           AND (
             (
               (
                 "triggerSource" = 'MANUAL'
                 OR ("triggerSource" = 'RETRY' AND "deadlineAt" IS NULL)
               )
               AND "queuePriority" BETWEEN 0 AND 99
             )
             OR (
               "triggerSource" = 'SYSTEM'
               AND "deadlineAt" IS NULL
               AND "queuePriority" BETWEEN 100 AND 999
             )
             OR (
               $2::boolean
               AND "triggerSource" NOT IN ('MANUAL', 'RETRY', 'LEGACY')
               AND "queuePriority" BETWEEN 100 AND 999
             )
           )
         ORDER BY "agedPriority" ASC, "availableAt" ASC, "createdAt" ASC, "id" ASC
         LIMIT 200
         FOR UPDATE SKIP LOCKED
       )
       UPDATE "system_jobs" AS job
       SET
         "effectivePriority" = eligible."agedPriority",
         "updatedAt" = $1
       FROM eligible
       WHERE job."id" = eligible."id"
         AND job."effectivePriority" IS DISTINCT FROM eligible."agedPriority"`,
      now,
      automaticWindowOpen,
      toJsonParameter(supportedCapabilities),
      executionLane
    )
  }

  private async acquireDispatcherTransactionLock(
    transaction: QueueSqlExecutor,
    executionLane: ExecutionLane
  ): Promise<void> {
    await transaction.$queryRawUnsafe(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0)) IS NULL AS "locked"`,
      resourceKeyForExecutionLane(executionLane)
    )
  }

  private async insertEvent(
    transaction: QueueSqlExecutor,
    event: {
      jobId: string
      type: string
      level: 'INFO' | 'WARN' | 'ERROR'
      attempt: number
      workerId?: string | null
      stage?: string | null
      progress?: number | null
      message?: string | null
      data?: unknown
      now: Date
    }
  ): Promise<void> {
    await transaction.$executeRawUnsafe(
      `INSERT INTO "system_job_events" (
         "jobId", "type", "level", "attempt", "workerId", "stage", "progress",
         "message", "data", "createdAt"
       ) VALUES ($1, $2, $3::"JobEventLevel", $4, $5, $6, $7, $8, $9::jsonb, $10)`,
      event.jobId,
      event.type,
      event.level,
      event.attempt,
      event.workerId ?? null,
      event.stage ?? null,
      event.progress ?? null,
      event.message === undefined || event.message === null
        ? null
        : truncate(redactSensitiveText(event.message), 4_096),
      toJsonParameter(sanitizeEventData(event.data)),
      event.now
    )
  }

  private runTransaction<T>(operation: (transaction: QueueSqlExecutor) => Promise<T>): Promise<T> {
    return this.database.$transaction(operation, {
      isolationLevel: 'ReadCommitted',
      maxWait: this.transactionMaxWaitMs,
      timeout: this.transactionTimeoutMs
    })
  }
}

function validateProgressUpdate(input: ExecutionProgressUpdate): void {
  if (!Number.isInteger(input.progress) || input.progress < 0 || input.progress > 100) {
    throw new Error('Execution progress must be an integer from 0 through 100')
  }
  if (input.stage !== undefined && input.stage !== null && input.stage.length > 80) {
    throw new Error('Execution stage cannot exceed 80 characters')
  }
  if (input.progressData !== undefined && input.progressData !== null) {
    jobProgressDataSchema.parse(input.progressData)
  }
}

function assertWorkerId(workerId: string): void {
  if (workerId.length === 0 || workerId.length > 120) {
    throw new Error('workerId must contain 1-120 characters')
  }
}

function executionLaneFromCapabilities(capabilities: readonly WorkerCapability[]): ExecutionLane {
  if (capabilities.length === 0) return 'BACKGROUND_WRITER'
  const lanes = new Set(
    capabilities.map((capability) => {
      const lane = executionLaneSchema.parse(capability.executionLane)
      if (lane !== executionLaneForJobType(capability.jobType)) {
        throw new Error(`Capability ${capability.jobType} must use ${executionLaneForJobType(capability.jobType)}`)
      }
      return lane
    })
  )
  if (lanes.size !== 1) throw new Error('A queue claim may contain capabilities from exactly one execution lane')
  return [...lanes][0]!
}

function assertFence(fence: ExecutionFence): void {
  assertWorkerId(fence.workerId)
  if (!fence.jobId || !Number.isSafeInteger(fence.attempt) || fence.attempt <= 0) {
    throw new Error('Execution fence requires a job id and positive integer attempt')
  }
  if (!UUID_PATTERN.test(fence.executionToken)) {
    throw new Error('Execution fence token must be a UUID')
  }
}

function toJsonParameter(value: unknown): string | null {
  if (value === undefined) {
    return null
  }
  return JSON.stringify(value)
}

function sanitizeError(value: string): string {
  return sanitizeDiagnosticText(value, 8_192)
}

function sanitizeEventData(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return truncate(redactSensitiveText(value), 4_096)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString(10)
  if (Array.isArray(value)) return value.map(sanitizeEventData)
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        SENSITIVE_EVENT_KEY.test(key) ? '[REDACTED]' : sanitizeEventData(nested)
      ])
    )
  }
  return redactSensitiveText(String(value))
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength)
}
