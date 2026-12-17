import type { Prisma as ContentPrisma } from '@pixishelf/db'
vi.mock('../../scan/media-content-write.ts', () => ({
  resolveExecutorMediaDirectory: vi.fn(async () => ({})),
  beginExecutorMediaWrite: vi.fn(async () => ({})),
  publishExecutorMediaWrite: vi.fn(
    async (
      tx: ContentPrisma.TransactionClient,
      _write: unknown,
      _outcome: unknown,
      action: (tx: ContentPrisma.TransactionClient) => Promise<unknown>
    ) => action(tx)
  )
}))
import { PassThrough } from 'node:stream'
import { dedupGuardFixture } from './dedup-guard-fixture.ts'
import type { Prisma } from '@pixishelf/db'
import {
  JobExecutionFenceError,
  TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME,
  type EnqueuedChildJob,
  type ExecutionContext,
  type ExecutionProgressUpdate,
  type FencedExecutionTransaction
} from '@pixishelf/job-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { publishMock, handoffMock, storageMocks } = vi.hoisted(() => ({
  publishMock: vi.fn(),
  handoffMock: vi.fn(),
  storageMocks: {
    buildArchiveStoragePaths: vi.fn(() => ({
      scanRootAbsolutePath: 'D:/archive',
      stagingRelativePath: '.archive-staging/import-1',
      stagingAbsolutePath: 'D:/archive/.archive-staging/import-1',
      finalRelativePath: 'sources/test/bucket/42/revisions/import-1',
      finalAbsolutePath: 'D:/archive/sources/test/bucket/42/revisions/import-1'
    })),
    pathExists: vi.fn(async () => false),
    prepareArchiveStagingDirectory: vi.fn(async () => 'D:/archive/.archive-staging/import-1'),
    prepareArchiveRevisionDirectory: vi.fn(async () => undefined),
    storeArchiveRemoteMedia: vi.fn(),
    validateArchiveStoredMedia: vi.fn(async () => undefined),
    writeArchiveManifest: vi.fn(async () => 'a'.repeat(64)),
    copyArchiveCheckpoint: vi.fn(async () => 'media/copied.jpg'),
    readArchiveManifestDigest: vi.fn(async () => 'a'.repeat(64)),
    resolveExistingPathWithinRoot: vi.fn(async () => 'D:/archive/.archive-staging/import-1'),
    assertArchiveManifestIdentity: vi.fn(async () => undefined)
  }
}))

vi.mock('../storage.js', () => storageMocks)
vi.mock('../phase-handoff.js', () => ({ handoffArchivePhase: handoffMock, ARCHIVE_PUBLICATION_LOCK: 7341902117 }))
vi.mock('../publisher.js', () => ({ publishArchiveImportInTransaction: publishMock }))

import { createArchiveExecutorRegistrations, executeArchiveImport, startArchiveImport } from '../executor.js'
import { ArchiveExecutorError } from '../errors.js'
import { DefaultArchiveMediaProviderRegistry } from '../provider-registry.js'
import {
  GovernedArchiveProviderRegistry,
  type ArchiveProviderGovernor,
  type ArchiveProviderPermit
} from '../provider-governor.js'
import type { ArchiveProvider } from '../types.js'

const archiveImport = {
  dedupSourceSnapshot: dedupGuardFixture('test', '42').snapshot,
  id: 'import-1',
  systemJobId: 'job-1',
  phase: 'DOWNLOAD',
  generationToken: null,
  sealedManifestSha256: null,
  providerKey: 'test',
  externalId: '42',
  externalRefId: null,
  submittedUrl: 'https://example.test/gallery/42',
  canonicalUrl: 'https://example.test/gallery/42',
  locator: {},
  status: 'PENDING' as const,
  requestedQuality: 'ORIGINAL' as const,
  selectedQuality: 'ORIGINAL' as const,
  decisionCode: null,
  normalizedMetadata: { titles: { display: 'Archive' }, relationships: [] },
  rawMetadata: {},
  metadataHash: 'a'.repeat(64),
  creatorBucket: 'bucket',
  stagingPath: '.archive-staging/import-1',
  totalItems: 0,
  completedItems: 0,
  failedItems: 0,
  warning: null,
  errorCode: null,
  errorMessage: null,
  publishedArtworkId: null,
  startedAt: null,
  finishedAt: null,
  retainUntil: null,
  cleanupRequestedAt: null,
  createdAt: new Date('2026-08-14T00:00:00.000Z'),
  updatedAt: new Date('2026-08-14T00:00:00.000Z'),
  items: []
}

const archiveItem = {
  id: 'item-1',
  archiveImportId: 'import-1',
  pageIndex: 0,
  sourcePageUrl: 'https://example.test/page/1',
  locator: {},
  expectedFilename: '001.jpg',
  status: 'PENDING' as const,
  attempts: 0,
  stagedPath: null,
  byteCount: null,
  mimeType: null,
  quality: null,
  width: null,
  height: null,
  sha256: null,
  errorCode: null,
  errorMessage: null,
  errorStage: null,
  remoteHost: null,
  startedAt: null,
  finishedAt: null,
  createdAt: new Date('2026-08-14T00:00:00.000Z'),
  updatedAt: new Date('2026-08-14T00:00:00.000Z')
}

const completedArchiveItem = {
  ...archiveItem,
  status: 'COMPLETED' as const,
  attempts: 1,
  stagedPath: 'media/001.jpg',
  byteCount: BigInt(128),
  mimeType: 'image/jpeg',
  quality: 'ORIGINAL' as const,
  width: 100,
  height: 100,
  sha256: 'b'.repeat(64)
}

describe('archive executor', () => {
  it.each(['ALL_INCOMPLETE', 'ITEM'] as const)(
    'consumes %s preparation once and counts the prepared rows',
    async (scope) => {
      const transaction = createTransaction()
      const rows = [
        { ...completedArchiveItem },
        { ...archiveItem, id: 'selected', pageIndex: 1, status: 'FAILED', attempts: 3, errorCode: 'OLD_FAILURE' },
        { ...archiveItem, id: 'other', pageIndex: 2, status: 'FAILED', attempts: 2, errorCode: 'INHERITED_FAILURE' }
      ]
      transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: 3, items: rows })
      let pending: unknown = scope === 'ITEM' ? { scope, itemId: 'selected' } : { scope }
      transaction.archiveImportExecution.findUnique.mockImplementation(
        async () =>
          ({
            jobId: 'job-1',
            archiveImportId: 'import-1',
            phase: 'DOWNLOAD',
            pendingDownloadPreparation: pending
          }) as never
      )
      transaction.archiveImportExecution.update.mockImplementation(async () => {
        pending = null
        return {} as never
      })
      transaction.archiveImportItem.updateMany.mockImplementation(async ({ where, data }) => {
        let count = 0
        for (const row of rows) {
          if (where.id && row.id !== where.id) continue
          if (typeof where.status === 'string' ? row.status !== where.status : row.status === 'COMPLETED') continue
          Object.assign(row, data)
          count++
        }
        return { count }
      })
      transaction.archiveImportItem.findMany.mockImplementation(async () => rows.map((row) => ({ ...row })))
      const context = createContext(transaction)
      const first = await startArchiveImport(context, dependencies(transaction), new Date())
      expect(first.archiveImport.items.find((row) => row.id === 'selected')).toMatchObject({
        status: 'PENDING',
        attempts: 0,
        errorCode: null
      })
      expect(first.archiveImport.completedItems).toBe(1)
      expect(first.archiveImport.failedItems).toBe(scope === 'ITEM' ? 1 : 0)
      expect(rows[0]).toMatchObject(completedArchiveItem)
      expect(pending).toBeNull()
      expect(transaction.archiveImportExecution.update).toHaveBeenCalledOnce()
      Object.assign(rows[1]!, { status: 'FAILED', attempts: 1, errorCode: 'THIS_EXECUTION_FAILURE' })
      await startArchiveImport(context, dependencies(transaction), new Date())
      expect(rows[1]).toMatchObject({ status: 'FAILED', attempts: 1, errorCode: 'THIS_EXECUTION_FAILURE' })
      expect(transaction.archiveImportExecution.update).toHaveBeenCalledOnce()
      pending = { scope: 'ALL_INCOMPLETE' }
      await startArchiveImport(context, dependencies(transaction), new Date())
      expect(rows[1]).toMatchObject({ status: 'PENDING', attempts: 0, errorCode: null })
      expect(transaction.archiveImportExecution.update).toHaveBeenCalledTimes(2)
    }
  )

  it.each(['source', 'cleanup'] as const)('does not consume preparation when the %s gate fails', async (gate) => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      ...(gate === 'source' ? { dedupSourceSnapshot: null } : { cleanupRequestedAt: new Date() })
    })
    await expect(
      startArchiveImport(createContext(transaction), dependencies(transaction), new Date())
    ).rejects.toBeInstanceOf(ArchiveExecutorError)
    expect(transaction.archiveImportExecution.findUnique).not.toHaveBeenCalled()
    expect(transaction.archiveImportExecution.update).not.toHaveBeenCalled()
    expect(transaction.archiveImportItem.updateMany).not.toHaveBeenCalled()
  })

  it('settles a legacy paused import without a fatal finalization or media writes', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, status: 'PAUSED' })
    const context = createContext(transaction)
    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )
    expect(context.__scope.pause).toHaveBeenCalledWith(expect.objectContaining({ reason: 'ACTION_REQUIRED' }))
    expect(transaction.archiveImport.updateMany).not.toHaveBeenCalled()
    expect(transaction.archiveImportItem.updateMany).not.toHaveBeenCalled()
    expect(context.__scope.fail).not.toHaveBeenCalled()
  })

  it('fails only the stale queue job when the archive belongs to a newer job', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, systemJobId: 'new-job' })
    const context = createContext(transaction)
    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )
    expect(context.__scope.fail).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'STATE_CONFLICT' }))
    expect(transaction.archiveImport.updateMany).not.toHaveBeenCalled()
    expect(transaction.archiveImportItem.updateMany).not.toHaveBeenCalled()
  })

  it.each([13, 27])('records all %i media failures exactly once without truncation', async (count) => {
    const transaction = createTransaction()
    const items = Array.from({ length: count }, (_, index) => ({
      ...archiveItem,
      id: `item-${index}`,
      pageIndex: index,
      expectedFilename: `${index}.jpg`
    }))
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: count, items })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    transaction.archiveImportItem.groupBy.mockResolvedValue([{ status: 'FAILED', _count: { _all: count } }])
    const failure = new ArchiveExecutorError('REMOTE_RESPONSE_INVALID', 'remote failed', {
      stage: 'MEDIA_STREAM',
      remoteHost: 'example.test:443',
      httpStatus: 502,
      cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })
    })
    transaction.archiveImportItem.findMany.mockResolvedValue(
      items.map((item) => ({
        ...item,
        status: 'FAILED',
        errorCode: failure.code,
        errorMessage: failure.message,
        errorStage: failure.stage,
        remoteHost: failure.remoteHost,
        attempts: 1
      }))
    )
    const context = createContext(transaction)
    const recordDiagnostic = vi.fn(async () => undefined)
    context.recordDiagnostic = recordDiagnostic
    const deps = dependencies(transaction)
    deps.config.maxMediaAttempts = 1
    deps.providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => {
          throw failure
        })
      }
    ])
    await executeArchiveImport(context, deps)
    const current = recordDiagnostic.mock.calls.filter(
      (call: unknown[]) => (call[1] as { origin?: string }).origin !== 'INHERITED'
    )
    expect(current).toHaveLength(count)
    expect(new Set(current.map((call: unknown[]) => (call[1] as { key: string }).key)).size).toBe(count)
    expect(recordDiagnostic).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({ error: failure, httpStatus: 502, stage: 'MEDIA_STREAM', itemAttempt: 1 })
    )
    const inherited = recordDiagnostic.mock.calls.filter(
      (call: unknown[]) => (call[1] as { origin?: string }).origin === 'INHERITED'
    )
    expect(inherited).toHaveLength(0)
    expect(transaction.archiveImportItem.findMany).not.toHaveBeenCalled()
  })

  it('freezes 205 inherited failures in three bounded transactions before finalization', async () => {
    const { transaction, context } = inheritedDiagnosticFixture(205)
    const batchSizes: number[] = []
    let count = 0
    context.recordDiagnostic = vi.fn(async () => {
      count += 1
    })
    const mutate = context.mutateInTransaction
    context.mutateInTransaction = (async (operation) => {
      const before = count
      const result = await mutate(operation)
      if (count > before) batchSizes.push(count - before)
      return result
    }) as typeof context.mutateInTransaction
    await executeArchiveImport(context, dependencies(transaction))
    expect(batchSizes).toEqual([100, 100, 5])
    expect(context.recordDiagnostic).toHaveBeenCalledTimes(205)
    expect(transaction.archiveImportItem.findMany).toHaveBeenCalledTimes(3)
    expect(context.__scope.fail).toHaveBeenCalledOnce()
  })

  it('stops inherited freezing at a committed batch on shutdown and freezes the full set on the next execution', async () => {
    const controller = new AbortController()
    const { transaction, context } = inheritedDiagnosticFixture(205, controller.signal)
    let count = 0
    context.recordDiagnostic = vi.fn(async () => {
      count += 1
    })
    const mutate = context.mutateInTransaction
    context.mutateInTransaction = (async (operation) => {
      const result = await mutate(operation)
      if (count === 100) controller.abort({ reason: 'SHUTDOWN' })
      return result
    }) as typeof context.mutateInTransaction
    await executeArchiveImport(context, dependencies(transaction))
    expect(context.recordDiagnostic).toHaveBeenCalledTimes(100)
    expect(transaction.archiveImportItem.findMany).toHaveBeenCalledTimes(1)
    expect(context.__scope.release).toHaveBeenCalledOnce()
    expect(context.__scope.fail).not.toHaveBeenCalled()
    const resumed = createContext(transaction)
    resumed.job.executionToken = '22222222-2222-4222-8222-222222222222'
    resumed.job.leaseToken = resumed.job.executionToken
    resumed.recordDiagnostic = vi.fn(async () => undefined)
    await executeArchiveImport(resumed, dependencies(transaction))
    expect(resumed.recordDiagnostic).toHaveBeenCalledTimes(205)
    expect(resumed.recordDiagnostic).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({ origin: 'INHERITED', targetId: 'old-204' })
    )
  })

  it('marks the report incomplete when a later inherited batch cannot be read', async () => {
    const { transaction, context } = inheritedDiagnosticFixture(205)
    const read = transaction.archiveImportItem.findMany.getMockImplementation() as (
      ...args: unknown[]
    ) => Promise<unknown>
    let batches = 0
    transaction.archiveImportItem.findMany.mockImplementation(async (...args: unknown[]) => {
      batches += 1
      if (batches === 2) throw new Error('checkpoint read failed')
      return read(...args)
    })
    context.recordDiagnostic = vi.fn(async () => undefined)
    await executeArchiveImport(context, dependencies(transaction))
    expect(context.recordDiagnostic).toHaveBeenCalledTimes(100)
    expect(context.__scope.fail).toHaveBeenCalledWith(expect.objectContaining({ diagnosticComplete: false }))
    expect(transaction.archiveImportItem.findMany).toHaveBeenCalledTimes(2)
  })

  it('copies old failed checkpoints as inherited when a later execution processes no new media', async () => {
    const transaction = createTransaction()
    const failed = {
      ...archiveItem,
      status: 'FAILED',
      attempts: 3,
      errorCode: 'REMOTE_NOT_FOUND',
      errorMessage: 'previously missing'
    }
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: 1, items: [failed] })
    transaction.archiveImportItem.groupBy.mockResolvedValue([{ status: 'FAILED', _count: { _all: 1 } }])
    transaction.archiveImportItem.findMany.mockResolvedValue([failed])
    const context = createContext(transaction)
    context.recordDiagnostic = vi.fn(async () => undefined)
    await executeArchiveImport(context, dependencies(transaction))
    expect(context.recordDiagnostic).toHaveBeenCalledExactlyOnceWith(
      transaction,
      expect.objectContaining({ origin: 'INHERITED', code: 'REMOTE_NOT_FOUND', message: 'previously missing' })
    )
  })

  beforeEach(() => {
    vi.clearAllMocks()
    handoffMock.mockImplementation(async (scope) => scope.complete({ result: { outcome: 'HANDOFF' } }))
    publishMock.mockResolvedValue({ artworkId: 42, revisionId: 'import-1', archivePath: 'sources/test/42' })
  })

  afterEach(() => vi.useRealTimers())

  it('registers backward-compatible ARCHIVE_IMPORT v1 and frozen-default-tag v2 executors', () => {
    const registrations = createArchiveExecutorRegistrations(dependencies(createTransaction()))
    expect(registrations).toHaveLength(8)
    expect(registrations[0]).toMatchObject({ jobType: 'ARCHIVE_IMPORT', definitionVersion: 1 })
    expect(registrations[0]!.parsePayload?.({ archiveImportId: 'import-1' })).toEqual({
      archiveImportId: 'import-1',
      defaultTagIds: []
    })
    expect(registrations[1]).toMatchObject({ jobType: 'ARCHIVE_IMPORT', definitionVersion: 2 })
    expect(registrations[1]!.parsePayload?.({ archiveImportId: 'import-1', defaultTagIds: [5, 2] })).toEqual({
      archiveImportId: 'import-1',
      defaultTagIds: [2, 5]
    })
    expect(
      registrations
        .filter((entry) => ['ARCHIVE_DOWNLOAD', 'ARCHIVE_PUBLISH'].includes(entry.jobType))
        .map(({ jobType, definitionVersion }) => [jobType, definitionVersion])
    ).toEqual([
      ['ARCHIVE_DOWNLOAD', 1],
      ['ARCHIVE_PUBLISH', 1],
      ['ARCHIVE_DOWNLOAD', 2],
      ['ARCHIVE_PUBLISH', 2],
      ['ARCHIVE_DOWNLOAD', 3],
      ['ARCHIVE_PUBLISH', 3]
    ])
    expect(() => registrations[0]!.parsePayload?.({ archiveImportId: '' })).toThrow()
  })

  it('reads and freezes database media concurrency under the shared advisory lock', async () => {
    const transaction = createTransaction()
    const context = createContext(transaction)
    const base = dependencies(transaction)
    const executorDependencies = {
      ...base,
      config: { scanRoot: base.config.scanRoot, maxMediaAttempts: base.config.maxMediaAttempts }
    }

    await executeArchiveImport(context, executorDependencies)

    expect(transaction.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock(hashtextextended'),
      'pixishelf:archive-media-concurrency'
    )
    expect(transaction.setting.findUnique).toHaveBeenCalledWith({
      where: { key: 'archive_media_concurrency' },
      select: { value: true }
    })
    expect(transaction.$queryRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(
      transaction.setting.findUnique.mock.invocationCallOrder[0]!
    )
  })

  it('hands off sealed download and completes the queue in the same fenced transaction callback', async () => {
    const order: string[] = []
    const transaction = createTransaction()
    publishMock.mockImplementation(async () => {
      order.push('publish')
      return { artworkId: 42, revisionId: 'import-1', archivePath: 'sources/test/42' }
    })
    const context = createContext(transaction, order)

    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(order).toEqual(['complete'])
    expect(publishMock).not.toHaveBeenCalled()
    expect(handoffMock).toHaveBeenCalledWith(
      context.__scope,
      context,
      'PUBLISH',
      expect.any(Date),
      expect.objectContaining({ digest: 'a'.repeat(64) })
    )
    expect(context.finalizeInTransaction).toHaveBeenCalledOnce()
  })

  it('passes frozen default tags into the fenced successor handoff', async () => {
    const transaction = createTransaction()
    const context = createContext(transaction)
    context.payload.defaultTagIds = [2, 5]

    await executeArchiveImport(context, dependencies(transaction))

    expect(handoffMock).toHaveBeenCalledWith(
      context.__scope,
      expect.objectContaining({ payload: { archiveImportId: 'import-1', defaultTagIds: [2, 5] } }),
      'PUBLISH',
      expect.any(Date),
      expect.any(Object)
    )
  })

  it('reconciles stale aggregate counts from durable item checkpoints before execution', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      totalItems: 1,
      completedItems: 0,
      items: [completedArchiveItem]
    })
    transaction.archiveImportItem.groupBy.mockResolvedValue([{ status: 'COMPLETED', _count: { _all: 1 } }])
    transaction.archiveImportItem.findMany.mockResolvedValue([completedArchiveItem])
    const context = createContext(transaction)

    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(transaction.archiveImport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ completedItems: 1, failedItems: 0 })
      })
    )
  })

  it('saves the aggregate and display comparison with the final batch of item results', async () => {
    const transaction = createTransaction()
    const sourceOriginalClaim = { width: 200, height: 200, minBytes: 260, maxBytes: 280 }
    const actualSha1 = 'c'.repeat(40)
    const downloadUrl = `https://node.hath.network/h/${actualSha1}-128-100-100-jpg/key;xres=1280/source.jpg`
    const deliveryEvidence = {
      version: 1,
      quality: 'DISPLAY',
      reason: 'EH_DISPLAY_DIFFERS_FROM_ORIGINAL_DECLARATION',
      actualSha1,
      sourceOriginalClaim
    }
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      selectedQuality: 'DISPLAY',
      totalItems: 1,
      items: [archiveItem]
    })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    transaction.archiveImportItem.groupBy
      .mockResolvedValueOnce([{ status: 'PENDING', _count: { _all: 1 } }])
      .mockResolvedValue([{ status: 'COMPLETED', _count: { _all: 1 } }])
    transaction.archiveImportItem.findMany.mockResolvedValue([{ ...completedArchiveItem, quality: 'DISPLAY' }])
    transaction.archiveImport.update.mockResolvedValueOnce({ completedItems: 1 }).mockResolvedValue(undefined)
    storageMocks.storeArchiveRemoteMedia.mockResolvedValueOnce({
      relativePath: completedArchiveItem.stagedPath,
      byteCount: completedArchiveItem.byteCount,
      mimeType: completedArchiveItem.mimeType,
      width: completedArchiveItem.width,
      height: completedArchiveItem.height,
      sha256: completedArchiveItem.sha256,
      quality: 'DISPLAY',
      deliveryEvidence
    })
    const stream = new PassThrough()
    const executorDependencies = dependencies(transaction)
    executorDependencies.providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => ({
          downloadUrl,
          stream,
          mimeType: 'image/jpeg',
          contentLength: 128,
          originalFilename: '001.jpg',
          quality: 'DISPLAY' as const,
          ehDelivery: { requestedQuality: 'DISPLAY' as const, originalResponse: false, sourceOriginalClaim },
          remoteHost: 'example.test'
        }))
      }
    ])
    const context = createContext(transaction)

    await expect(executeArchiveImport(context, executorDependencies)).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(transaction.archiveImport.update).toHaveBeenCalledWith({
      where: { id: 'import-1' },
      data: { completedItems: 1, failedItems: 0 }
    })
    expect(transaction.archiveImportItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'COMPLETED',
          lastDownloadUrl: downloadUrl,
          lastDownloadAttempt: 1,
          deliveryEvidence: {
            ...deliveryEvidence,
            downloadUrl,
            attempt: 1,
            sha256: completedArchiveItem.sha256,
            byteCount: '128'
          }
        })
      })
    )
    expect(context.progress).toHaveBeenCalledWith(expect.objectContaining({ message: '已下载 1/1', progress: 95 }))
  })

  it.each([
    ['PAUSING', 'PAUSED', 'pause'],
    ['CANCELLING', 'CANCELLED', 'cancel']
  ] as const)(
    'honors locked %s control before publishing domain state',
    async (executionStatus, archiveStatus, finalizer) => {
      const transaction = createTransaction()
      const context = createContext(transaction, [], new AbortController().signal, executionStatus)

      await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
        TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
      )

      expect(publishMock).not.toHaveBeenCalled()
      expect(transaction.archiveImport.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: archiveStatus }) })
      )
      expect(context.__scope[finalizer]).toHaveBeenCalledOnce()
      expect(context.__scope.complete).not.toHaveBeenCalled()
    }
  )

  it('does not attempt an ordinary or second terminal transition when fenced publication fails', async () => {
    const transaction = createTransaction()
    const context = createContext(transaction)
    handoffMock.mockRejectedValueOnce(new Error('publisher fault injection'))

    await expect(executeArchiveImport(context, dependencies(transaction))).rejects.toThrow('publisher fault injection')

    expect(context.finalizeInTransaction).toHaveBeenCalledOnce()
  })

  it('releases a claimed import without changing domain state when staging cleanup won the race', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      cleanupRequestedAt: new Date('2026-08-18T00:00:00.000Z')
    })
    const context = createContext(transaction)

    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(context.__scope.release).toHaveBeenCalledWith('归档导入恢复前将先执行清理')
    expect(context.__scope.fail).not.toHaveBeenCalled()
    expect(transaction.archiveImport.updateMany).not.toHaveBeenCalled()
    expect(storageMocks.prepareArchiveStagingDirectory).not.toHaveBeenCalled()
  })

  it('atomically cancels the ArchiveImport when cancellation arrives before domain startup', async () => {
    const transaction = createTransaction()
    const controller = new AbortController()
    controller.abort({ reason: 'CANCEL_REQUESTED' })
    const context = createContext(transaction, [], controller.signal)

    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(transaction.archiveImport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) })
    )
    expect(transaction.archiveUploaderCatalogItem.updateMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { lastArchiveImportId: 'import-1' },
          { providerKey: archiveImport.providerKey, externalId: archiveImport.externalId }
        ]
      },
      data: expect.objectContaining({
        lastArchiveImportId: 'import-1',
        lastOutcome: 'CANCELLED',
        lastErrorCode: 'CANCELLED',
        lastErrorMessage: '归档导入已取消'
      })
    })
    expect(context.__scope.cancel).toHaveBeenCalledWith('归档导入已取消')
    expect(transaction.archiveImport.findUnique).toHaveBeenCalledWith({
      where: { id: 'import-1' },
      select: { providerKey: true, externalId: true, canonicalUrl: true }
    })
  })

  it.each([
    ['PAUSE_REQUESTED', 'PAUSED', 'pause'],
    ['SHUTDOWN', 'PENDING', 'release']
  ] as const)('atomically handles %s with the shared lifecycle finalizer', async (reason, status, finalizer) => {
    const transaction = createTransaction()
    const controller = new AbortController()
    controller.abort({ reason })
    const context = createContext(transaction, [], controller.signal)

    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(transaction.archiveImport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status }) })
    )
    expect(context.__scope[finalizer]).toHaveBeenCalledOnce()
  })

  it('atomically pauses when PAUSING rejects a checkpoint before the abort signal arrives', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      totalItems: 1,
      items: [archiveItem]
    })
    const context = createContext(transaction, [], new AbortController().signal, 'PAUSING')
    vi.mocked(context.mutateInTransaction)
      .mockImplementationOnce(async (operation: (tx: typeof transaction) => Promise<unknown>) => operation(transaction))
      .mockRejectedValue(new JobExecutionFenceError('job-1'))

    await expect(executeArchiveImport(context, dependencies(transaction))).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(transaction.archiveImport.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'PAUSED' }) })
    )
    expect(context.__scope.pause).toHaveBeenCalledWith({
      reason: 'USER_REQUESTED',
      message: '归档导入已暂停'
    })
    expect(context.finalizeInTransaction).toHaveBeenCalledOnce()
  })

  it('pauses a large batch on a source ban without retrying or draining the remaining pages', async () => {
    const transaction = createTransaction()
    const items = Array.from({ length: 100 }, (_, pageIndex) => ({ ...archiveItem, id: 'page-' + pageIndex, pageIndex }))
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: items.length, items })
    transaction.setting.findUnique.mockResolvedValue({ value: '1' })
    const context = createContext(transaction)
    const deps = dependencies(transaction)
    deps.config.mediaConcurrency = 1
    const openMedia = vi.fn(async () => {
      throw new ArchiveExecutorError('REMOTE_RATE_LIMITED', '来源暂时封禁', {
        pause: true, recoverable: true, httpStatus: 200, stage: 'SOURCE_PAGE', retryAfterMs: 74_100_000
      })
    })
    deps.providers = new DefaultArchiveMediaProviderRegistry([{ key: 'test', openMedia }])
    await executeArchiveImport(context, deps)
    expect(openMedia).toHaveBeenCalledOnce()
    expect(deps.sleep).not.toHaveBeenCalled()
    expect(context.__scope.pause).toHaveBeenCalledWith(expect.objectContaining({ message: '来源暂时封禁' }))
    expect(context.__scope.fail).not.toHaveBeenCalled()
    expect(transaction.archiveImport.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'PAUSED', errorCode: 'REMOTE_RATE_LIMITED' })
    }))
  })

  it('atomically pauses a running import when provider action is required', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      totalItems: 1,
      items: [archiveItem]
    })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    const context = createContext(transaction)
    const executorDependencies = dependencies(transaction)
    executorDependencies.providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => {
          throw new ArchiveExecutorError('ORIGINAL_UNAVAILABLE', 'Choose display quality to continue', {
            pause: true,
            recoverable: true,
            decisionCode: 'USE_DISPLAY_QUALITY'
          })
        })
      }
    ])

    await expect(executeArchiveImport(context, executorDependencies)).resolves.toEqual(
      TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    )

    expect(transaction.archiveImport.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'PAUSED',
          decisionCode: 'USE_DISPLAY_QUALITY',
          errorCode: 'ORIGINAL_UNAVAILABLE'
        })
      })
    )
    expect(context.__scope.pause).toHaveBeenCalledWith({
      reason: 'ACTION_REQUIRED',
      message: 'Choose display quality to continue',
      data: {
        errorCode: 'ORIGINAL_UNAVAILABLE',
        decisionCode: 'USE_DISPLAY_QUALITY'
      }
    })
    expect(context.finalizeInTransaction).toHaveBeenCalledOnce()
  })

  it.each([
    ['https://cdn.hath.network:2443/image.jpg?key=download-token', true],
    ['http://cdn.hath.network:2244/image.jpg', true],
    ['https://user:password@cdn.hath.network/image.jpg', false],
    ['file:///private/image.jpg', false],
    [undefined, false]
  ] as const)(
    'records only a valid observed response URL %s before a later media failure',
    async (downloadUrl, valid) => {
      const transaction = createTransaction()
      transaction.archiveImport.findUnique.mockResolvedValue({
        ...archiveImport,
        totalItems: 1,
        items: [
          {
            ...archiveItem,
            lastDownloadUrl: 'https://old.test/old',
            lastDownloadAt: new Date(),
            lastDownloadAttempt: 0
          }
        ]
      })
      transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
      const context = createContext(transaction)
      const recordDiagnostic = vi.fn(async () => undefined)
      context.recordDiagnostic = recordDiagnostic
      const stream = new PassThrough()
      const base = dependencies(transaction)
      const executorDependencies = {
        ...base,
        config: { ...base.config, maxMediaAttempts: 1 },
        providers: new DefaultArchiveMediaProviderRegistry([
          {
            key: 'test',
            openMedia: vi.fn(async () => ({
              stream,
              mimeType: 'image/jpeg',
              contentLength: 1,
              originalFilename: null,
              quality: 'ORIGINAL' as const,
              remoteHost: 'cdn.hath.network',
              ...(downloadUrl ? { downloadUrl } : {})
            }))
          }
        ])
      }
      storageMocks.storeArchiveRemoteMedia.mockRejectedValueOnce(
        new ArchiveExecutorError('MEDIA_INVALID', 'media validation failed', { stage: 'MEDIA_VALIDATION' })
      )
      await executeArchiveImport(context, executorDependencies).catch(() => undefined)
      const writes = transaction.archiveImportItem.updateMany.mock.calls.map(
        ([call]) => call as { data: Record<string, unknown> }
      )
      const observations = writes.filter((call) => typeof call.data.lastDownloadUrl === 'string')
      expect(observations).toHaveLength(valid ? 1 : 0)
      if (valid) {
        expect(observations[0]?.data).toMatchObject({
          lastDownloadUrl: downloadUrl,
          lastDownloadAt: new Date('2026-08-14T01:00:00.000Z'),
          lastDownloadAttempt: 1
        })
      }
      expect(writes.find((call) => call.data.status === 'FAILED')?.data.lastDownloadUrl).toBe(
        valid ? downloadUrl : null
      )
      expect(stream.destroyed).toBe(true)
      expect(
        JSON.stringify([
          vi.mocked(context.progress).mock.calls,
          recordDiagnostic.mock.calls,
          vi.mocked(context.logger.error).mock.calls
        ])
      ).not.toContain('download-token')
    }
  )

  it('does not hand off a download when its batch cannot save the observed result', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: 1, items: [archiveItem] })
    transaction.archiveImportItem.updateMany.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        count: typeof data.lastDownloadUrl === 'string' ? 0 : 1
      })
    )
    storageMocks.storeArchiveRemoteMedia.mockResolvedValueOnce({
      relativePath: completedArchiveItem.stagedPath,
      byteCount: completedArchiveItem.byteCount,
      mimeType: completedArchiveItem.mimeType,
      width: completedArchiveItem.width,
      height: completedArchiveItem.height,
      sha256: completedArchiveItem.sha256
    })
    const stream = new PassThrough()
    const base = dependencies(transaction)
    const providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => ({
          downloadUrl: 'https://cdn.hath.network:2443/image.jpg',
          stream,
          mimeType: 'image/jpeg',
          contentLength: 1,
          originalFilename: null,
          quality: 'ORIGINAL' as const,
          remoteHost: 'cdn.hath.network'
        }))
      }
    ])
    await executeArchiveImport(createContext(transaction), {
      ...base,
      providers,
      config: { ...base.config, maxMediaAttempts: 1 }
    }).catch(() => undefined)
    expect(storageMocks.storeArchiveRemoteMedia).toHaveBeenCalledOnce()
    expect(handoffMock).not.toHaveBeenCalled()
    expect(stream.destroyed).toBe(true)
    expect(transaction.archiveImportItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) })
    )
  })

  it('saves the observed URL together with a subsequent stream failure', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: 1, items: [archiveItem] })
    const stream = new PassThrough()
    const reset = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    storageMocks.storeArchiveRemoteMedia.mockRejectedValueOnce(
      new ArchiveExecutorError('REMOTE_RESPONSE_INVALID', 'stream reset', { stage: 'MEDIA_STREAM', cause: reset })
    )
    const context = createContext(transaction)
    const recordDiagnostic = vi.fn(async () => undefined)
    context.recordDiagnostic = recordDiagnostic
    const base = dependencies(transaction)
    const downloadUrl = 'https://cdn.hath.network:2443/image.jpg?key=observed'
    const providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => ({
          downloadUrl,
          stream,
          mimeType: 'image/jpeg',
          contentLength: 1,
          originalFilename: null,
          quality: 'ORIGINAL' as const,
          remoteHost: 'cdn.hath.network'
        }))
      }
    ])
    await executeArchiveImport(context, { ...base, providers, config: { ...base.config, maxMediaAttempts: 1 } }).catch(
      () => undefined
    )
    expect(storageMocks.storeArchiveRemoteMedia).toHaveBeenCalledOnce()
    expect(transaction.archiveImportItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastDownloadUrl: downloadUrl, lastDownloadAttempt: 1 })
      })
    )
    expect(recordDiagnostic).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({ stage: 'MEDIA_STREAM', error: expect.objectContaining({ cause: reset }) })
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stream.listenerCount('error')).toBe(0)
  })

  it('clears previous download observations when the next request fails before a response', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      totalItems: 1,
      items: [
        {
          ...archiveItem,
          attempts: 1,
          lastDownloadUrl: 'https://old.test/old',
          lastDownloadAt: new Date(),
          lastDownloadAttempt: 1
        }
      ]
    })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    const base = dependencies(transaction)
    const providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => {
          throw new ArchiveExecutorError('INTERNAL', 'connection timed out', {
            recoverable: true,
            stage: 'MEDIA_REQUEST'
          })
        })
      }
    ])
    await executeArchiveImport(createContext(transaction), {
      ...base,
      providers,
      config: { ...base.config, maxMediaAttempts: 2 }
    }).catch(() => undefined)
    const writes = transaction.archiveImportItem.updateMany.mock.calls.map(
      ([call]) => call as { data: Record<string, unknown> }
    )
    expect(writes.find((call) => call.data.status === 'FAILED')?.data).toMatchObject({
      lastDownloadUrl: null,
      lastDownloadAt: null,
      lastDownloadAttempt: null
    })
    expect(writes.some((call) => typeof call.data.lastDownloadUrl === 'string')).toBe(false)
  })

  it('refreshes media on retries without exceeding the existing item attempt budget', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: 1, items: [archiveItem] })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    const openMedia = vi.fn<(item: unknown, context: unknown) => Promise<never>>(async () => {
      throw new ArchiveExecutorError('REMOTE_RESPONSE_INVALID', 'connection reset', {
        recoverable: true,
        stage: 'MEDIA_STREAM'
      })
    })
    const base = dependencies(transaction)
    await executeArchiveImport(createContext(transaction), {
      ...base,
      providers: new DefaultArchiveMediaProviderRegistry([{ key: 'test', openMedia }])
    }).catch(() => undefined)
    expect(openMedia).toHaveBeenCalledTimes(3)
    expect(openMedia.mock.calls.map(([, context]) => (context as { reloadMedia: boolean }).reloadMedia)).toEqual([
      false,
      true,
      true
    ])
  })

  it('destroys an unconsumed remote stream so a local storage failure releases its provider permit', async () => {
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      totalItems: 1,
      items: [archiveItem]
    })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    const context = createContext(transaction)
    const stream = new PassThrough()
    const permit: ArchiveProviderPermit = {
      id: 'download-permit-1',
      providerKey: 'test',
      requestClass: 'DOWNLOAD'
    }
    const governor = {
      acquire: vi.fn(async () => permit),
      release: vi.fn(() => undefined),
      penalize: vi.fn(async () => undefined)
    } satisfies ArchiveProviderGovernor
    const provider: ArchiveProvider = {
      key: 'test',
      requestGovernance: 'PER_REQUEST',
      accepts: () => true,
      identifySource: (input: string) => ({
        kind: 'PROVIDER',
        providerKey: 'test',
        externalId: new URL(input).pathname.split('/')[2] ?? '1'
      }),
      resolve: vi.fn(),
      openMedia: vi.fn(async (_item, downloadContext) =>
        downloadContext.runDownloadStreamRequest!(async () => ({
          stream,
          mimeType: 'image/jpeg',
          contentLength: null,
          originalFilename: '001.jpg',
          quality: 'ORIGINAL' as const,
          remoteHost: 'example.test'
        }))
      )
    }
    storageMocks.storeArchiveRemoteMedia.mockRejectedValueOnce(
      new ArchiveExecutorError('STORAGE_FULL', 'local open failed', { recoverable: true, stage: 'STORAGE' })
    )
    const baseDependencies = dependencies(transaction)
    const executorDependencies = {
      ...baseDependencies,
      config: { ...baseDependencies.config, maxMediaAttempts: 1 },
      providers: new GovernedArchiveProviderRegistry(new DefaultArchiveMediaProviderRegistry([provider]), governor)
    }

    await executeArchiveImport(context, executorDependencies).catch(() => undefined)

    expect(stream.destroyed).toBe(true)
    expect(transaction.archiveImportItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED', errorCode: 'STORAGE_FULL' })
      })
    )
    await vi.waitFor(() => expect(governor.release).toHaveBeenCalledWith(permit))
  })

  it('aborts an in-flight remote stream when realtime progress loses its execution fence', async () => {
    vi.useFakeTimers()
    const transaction = createTransaction()
    transaction.archiveImport.findUnique.mockResolvedValue({
      ...archiveImport,
      totalItems: 1,
      items: [archiveItem]
    })
    transaction.archiveImportItem.updateMany.mockResolvedValue({ count: 1 })
    const stream = new PassThrough()
    stream.on('error', () => undefined)
    const executorDependencies = dependencies(transaction)
    executorDependencies.providers = new DefaultArchiveMediaProviderRegistry([
      {
        key: 'test',
        openMedia: vi.fn(async () => ({
          stream,
          mimeType: 'image/jpeg',
          contentLength: null,
          originalFilename: '001.jpg',
          quality: 'ORIGINAL' as const,
          remoteHost: 'example.test'
        }))
      }
    ])
    storageMocks.storeArchiveRemoteMedia.mockImplementationOnce(
      async ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const context = createContext(transaction)
    const fenceFailure = new JobExecutionFenceError('job-1')
    context.progress.mockImplementation(async (update) => {
      if (update.persistenceMode === 'REALTIME') throw fenceFailure
    })

    const execution = executeArchiveImport(context, executorDependencies)
    await vi.waitFor(() => expect(storageMocks.storeArchiveRemoteMedia).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(5_000)
    await execution.catch(() => undefined)

    expect(stream.destroyed).toBe(true)
    expect(context.progress).toHaveBeenCalledWith(expect.objectContaining({ persistenceMode: 'REALTIME' }))
  })

  it('performs no domain callback or terminal settlement after the execution fence is lost', async () => {
    const transaction = createTransaction()
    const context = createContext(transaction)
    context.mutateInTransaction = vi.fn(async () => {
      throw new JobExecutionFenceError('job-1')
    }) as never
    context.finalizeInTransaction.mockRejectedValueOnce(new JobExecutionFenceError('job-1'))

    await expect(executeArchiveImport(context, dependencies(transaction))).rejects.toBeInstanceOf(
      JobExecutionFenceError
    )

    expect(transaction.archiveImport.findUnique).not.toHaveBeenCalled()
    expect(transaction.archiveImport.updateMany).not.toHaveBeenCalled()
    expect(context.finalizeInTransaction).toHaveBeenCalledOnce()
    expect(context.__scope.fail).not.toHaveBeenCalled()
  })
})

function dependencies(transaction: ReturnType<typeof createTransaction>) {
  return {
    database: {
      $transaction: (operation: (tx: typeof transaction) => Promise<unknown>) => operation(transaction)
    } as never,
    config: { scanRoot: 'D:/archive', mediaConcurrency: 2, maxMediaAttempts: 3 },
    providers: new DefaultArchiveMediaProviderRegistry([{ key: 'test', openMedia: vi.fn() }]),
    now: () => new Date('2026-08-14T01:00:00.000Z'),
    random: () => 0,
    sleep: vi.fn(async () => undefined)
  }
}

function createTransaction() {
  const guard = dedupGuardFixture('test', '42')
  const current: Record<string, unknown> = { ...archiveImport }
  const findUnique = vi.fn(async () => current)
  const generations = new Map<string, Record<string, unknown>>()
  return {
    $queryRaw: guard.queryRaw,
    $queryRawUnsafe: vi.fn(async () => [{ lock: null }]),
    setting: {
      findUnique: vi.fn(async () => ({ value: '4' }))
    },
    archiveStagingGeneration: {
      findUnique: vi.fn(async ({ where }: { where: { token: string } }) => generations.get(where.token) ?? null),
      create: vi.fn(async ({ data }: { data: { token: string } & Record<string, unknown> }) => {
        generations.set(data.token, { ...data })
        return data
      }),
      update: vi.fn(async ({ where, data }: { where: { token: string }; data: Record<string, unknown> }) =>
        Object.assign(generations.get(where.token)!, data)
      ),
      updateMany: vi.fn(async ({ where, data }: { where: { token?: string }; data: Record<string, unknown> }) => {
        for (const row of generations.values()) if (!where.token || row.token === where.token) Object.assign(row, data)
        return { count: 1 }
      })
    },
    archiveDeletedIdentity: { findUnique: vi.fn(async () => null) },
    archiveImportExecution: { findUnique: vi.fn(async () => null), update: vi.fn() },
    archiveImport: {
      findUnique,
      findUniqueOrThrow: vi.fn(async () => (await findUnique.mock.results.at(-1)?.value) ?? current),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = (await findUnique.mock.results.at(-1)?.value) ?? current
        Object.assign(row, data)
        return { count: 1 }
      }),
      update: vi.fn()
    },
    archiveImportItem: {
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 0 })),
      groupBy: vi.fn(async () => []),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0)
    },
    archiveUploaderCatalogItem: {
      updateMany: vi.fn(async () => ({ count: 1 }))
    }
  } as unknown as Prisma.TransactionClient & {
    $queryRawUnsafe: ReturnType<typeof vi.fn>
    setting: { findUnique: ReturnType<typeof vi.fn> }
    archiveImportExecution: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> }
    archiveImport: {
      findUnique: ReturnType<typeof vi.fn>
      updateMany: ReturnType<typeof vi.fn>
      update: ReturnType<typeof vi.fn>
    }
    archiveImportItem: {
      updateMany: ReturnType<typeof vi.fn>
      groupBy: ReturnType<typeof vi.fn>
      findMany: ReturnType<typeof vi.fn>
      count: ReturnType<typeof vi.fn>
    }
    archiveUploaderCatalogItem: { updateMany: ReturnType<typeof vi.fn> }
  }
}

function createContext(
  transaction: ReturnType<typeof createTransaction>,
  order: string[] = [],
  signal: AbortSignal = new AbortController().signal,
  executionStatus: 'RUNNING' | 'PAUSING' | 'CANCELLING' = 'RUNNING'
) {
  const scope = {
    transaction,
    executionStatus,
    controlStatus:
      executionStatus === 'CANCELLING'
        ? 'CANCEL_REQUESTED'
        : executionStatus === 'PAUSING'
          ? 'PAUSE_REQUESTED'
          : 'CONTINUE',
    complete: vi.fn(async () => {
      order.push('complete')
    }),
    fail: vi.fn(),
    retry: vi.fn(),
    skip: vi.fn(),
    pause: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    cancel: vi.fn(async () => {
      order.push('cancel')
    })
  } as unknown as FencedExecutionTransaction<Prisma.TransactionClient>
  const context = {
    job: {
      id: 'job-1',
      type: 'ARCHIVE_DOWNLOAD',
      executionLane: 'ARCHIVE_DOWNLOAD',
      definitionVersion: 1,
      status: 'RUNNING',
      triggerSource: 'MANUAL',
      payload: { archiveImportId: 'import-1', defaultTagIds: [] },
      attempt: 1,
      maxAttempts: 3,
      effectivePriority: 10,
      availableAt: new Date(),
      deadlineAt: null,
      workerId: 'worker-1',
      leaseToken: '11111111-1111-4111-8111-111111111111',
      leaseExpiresAt: new Date(Date.now() + 60_000),
      heartbeatAt: new Date(),
      startedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      executionToken: '11111111-1111-4111-8111-111111111111'
    },
    payload: { archiveImportId: 'import-1', defaultTagIds: [] },
    signal,
    progress: vi.fn(async () => undefined),
    enqueueChild: vi.fn(async () => ({ id: 'child', created: true })),
    mutateInTransaction: vi.fn(async (operation: (tx: typeof transaction) => Promise<unknown>) =>
      operation(transaction)
    ),
    finalizeInTransaction: vi.fn(async (operation: (value: typeof scope) => Promise<void>) => {
      await operation(scope)
      return TRANSACTIONALLY_FINALIZED_EXECUTION_OUTCOME
    }),
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    __scope: scope
  }
  return context as unknown as ExecutionContext<
    { archiveImportId: string; defaultTagIds: number[] },
    EnqueuedChildJob
  > & {
    finalizeInTransaction: ReturnType<typeof vi.fn>
    progress: ReturnType<typeof vi.fn<(update: ExecutionProgressUpdate) => Promise<void>>>
    __scope: typeof scope
  }
}

function inheritedDiagnosticFixture(count: number, signal = new AbortController().signal) {
  const transaction = createTransaction()
  const items = Array.from({ length: count }, (_, index) => ({
    ...archiveItem,
    id: `old-${index}`,
    pageIndex: index,
    status: 'FAILED' as const,
    attempts: 3,
    errorCode: 'REMOTE_NOT_FOUND',
    errorMessage: 'previous failure'
  }))
  transaction.archiveImport.findUnique.mockResolvedValue({ ...archiveImport, totalItems: count, items })
  transaction.archiveImportItem.groupBy.mockResolvedValue([{ status: 'FAILED', _count: { _all: count } }])
  transaction.archiveImportItem.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    items.filter((item) => where.id.in.includes(item.id))
  )
  const context = createContext(transaction, [], signal)
  return { transaction, context }
}
