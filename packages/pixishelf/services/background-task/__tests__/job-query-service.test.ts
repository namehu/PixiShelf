import { describe, expect, it, vi } from 'vitest'
import { getJobDashboard, listJobs } from '../job-query-service'
import { jobRecord, workerRecord } from './test-fixtures'

describe('listJobs', () => {
  it('returns cursor pagination and redacted wire DTOs', async () => {
    const first = jobRecord({
      id: 'job-2',
      payload: {
        token: 'private',
        nested: { databaseUrl: 'postgresql://url-user:url-secret@postgres/pixishelf' }
      },
      error: 'Bearer abc.def; dsn=postgresql://url-user:url-secret@postgres/pixishelf'
    })
    const second = jobRecord({ id: 'job-1' })
    const findMany = vi.fn().mockResolvedValueOnce([first, second]).mockResolvedValue([])
    const result = await listJobs({ limit: 1, statuses: ['PENDING'] }, {
      systemJob: { findMany },
      workerInstance: {}
    } as never)

    expect(JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString())).toEqual({
      id: 'job-2',
      createdAt: first.createdAt.toISOString()
    })
    expect(result.items[0]).toMatchObject({
      id: 'job-2',
      executionLane: 'BACKGROUND_WRITER',
      payload: { token: '[REDACTED]', nested: { databaseUrl: '[REDACTED]' } },
      createdAt: '2026-08-14T10:00:00.000Z'
    })
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: expect.arrayContaining([expect.objectContaining({ definitionVersion: { gte: 1 } })])
        }),
        take: 2
      })
    )
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('url-user')
    expect(serialized).not.toContain('url-secret')
    expect(serialized).not.toContain('abc.def')
  })

  it('removes archive URL path tokens from job payload, result, message, and error fields', async () => {
    const privateUrl = 'https://e-hentai.org/g/123/private-token/'
    const findMany = vi.fn().mockResolvedValue([
      jobRecord({
        type: 'ARCHIVE_IMPORT',
        payload: { source: privateUrl },
        result: { nested: [privateUrl] },
        message: `resolved ${privateUrl}`,
        error: `failed ${privateUrl}`
      })
    ])
    const result = await listJobs({ limit: 20 }, {
      systemJob: { findMany },
      workerInstance: {}
    } as never)

    const serialized = JSON.stringify(result)
    expect(serialized).toContain('https://e-hentai.org/g/…')
    expect(serialized).not.toContain('private-token')
  })
})

describe('getJobDashboard', () => {
  const archiveImport = { count: vi.fn().mockResolvedValue(6) }
  it('uses fresh READY and STOPPING presence and normalizes pre-lane worker capabilities', async () => {
    const systemJob = {
      groupBy: vi.fn().mockResolvedValue([{ status: 'PENDING', _count: { _all: 3 } }]),
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([jobRecord()]).mockResolvedValue([])
    }
    const workerInstance = {
      findMany: vi.fn().mockResolvedValue([
        workerRecord(),
        workerRecord({
          workerId: 'worker-draining',
          status: 'STOPPING',
          capabilities: [{ jobType: 'ARCHIVE_RESOLVE_ITEM', executionLane: 'ARCHIVE_RESOLVE', definitionVersions: [1] }]
        })
      ])
    }
    const result = await getJobDashboard(
      { systemJob, workerInstance, archiveImport } as never,
      () => new Date('2026-08-14T10:01:30.000Z')
    )

    expect(result).toMatchObject({ queuedCount: 3, activeCount: 0, archiveUnfinishedCount: 6 })
    expect(archiveImport.count).toHaveBeenCalledWith({
      where: { publishedArtworkDeletedAt: null, status: { in: ['PENDING', 'RUNNING', 'PAUSED', 'CANCELLING'] } }
    })
    expect(systemJob.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ['PENDING', 'RUNNING', 'PAUSING', 'PAUSED', 'RETRY_WAIT', 'CANCELLING'] }
        })
      })
    )
    expect(result.runningJob).toBeNull()
    expect(result.workers[0]).toMatchObject({
      workerId: 'worker-1',
      capabilities: [{ jobType: 'SCAN', executionLane: 'BACKGROUND_WRITER', definitionVersions: [1] }]
    })
    expect(result.lanes).toEqual([
      { executionLane: 'ARCHIVE_RESOLVE', status: 'DRAINING', runningJob: null },
      { executionLane: 'ARCHIVE_DOWNLOAD', status: 'ERROR', runningJob: null },
      { executionLane: 'BACKGROUND_WRITER', status: 'READY', runningJob: null }
    ])
  })

  it('ignores stale READY and STOPPING worker presence', async () => {
    const systemJob = {
      groupBy: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([])
    }
    const workerInstance = {
      findMany: vi.fn().mockResolvedValue([
        workerRecord(),
        workerRecord({
          workerId: 'worker-draining',
          status: 'STOPPING',
          capabilities: [{ jobType: 'ARCHIVE_RESOLVE_ITEM', executionLane: 'ARCHIVE_RESOLVE', definitionVersions: [1] }]
        })
      ])
    }
    const result = await getJobDashboard(
      { systemJob, workerInstance, archiveImport } as never,
      () => new Date('2026-08-14T10:01:30.001Z')
    )

    expect(result.lanes).toEqual([
      { executionLane: 'ARCHIVE_RESOLVE', status: 'ERROR', runningJob: null },
      { executionLane: 'ARCHIVE_DOWNLOAD', status: 'ERROR', runningJob: null },
      { executionLane: 'BACKGROUND_WRITER', status: 'ERROR', runningJob: null }
    ])
  })

  it('keeps a persisted running job ahead of stale worker presence', async () => {
    const runningJob = jobRecord({ status: 'RUNNING' })
    const systemJob = {
      groupBy: vi.fn().mockResolvedValue([{ status: 'RUNNING', _count: { _all: 1 } }]),
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValueOnce([runningJob]).mockResolvedValueOnce([runningJob]).mockResolvedValue([])
    }
    const workerInstance = { findMany: vi.fn().mockResolvedValue([workerRecord()]) }
    const result = await getJobDashboard(
      { systemJob, workerInstance, archiveImport } as never,
      () => new Date('2026-08-14T10:01:30.001Z')
    )

    expect(result.lanes).toEqual([
      { executionLane: 'ARCHIVE_RESOLVE', status: 'ERROR', runningJob: null },
      { executionLane: 'ARCHIVE_DOWNLOAD', status: 'ERROR', runningJob: null },
      {
        executionLane: 'BACKGROUND_WRITER',
        status: 'RUNNING',
        runningJob: expect.objectContaining({ id: runningJob.id })
      }
    ])
  })

  it('collapses active Pixiv children into one batch with aggregate progress', async () => {
    const parent = jobRecord({
      id: 'artist-batch',
      type: 'PIXIV_ARTIST_ENRICHMENT',
      status: 'COMPLETED',
      progress: 100,
      payload: { mode: 'DISCOVER' }
    })
    const child = jobRecord({
      id: 'artist-child-4',
      type: 'PIXIV_ARTIST_ENRICHMENT',
      status: 'RUNNING',
      progress: 30,
      parentJobId: parent.id,
      payload: { mode: 'ARTIST', artistId: 4 }
    })
    const systemJob = {
      groupBy: vi
        .fn()
        .mockResolvedValueOnce([{ status: 'COMPLETED', _count: { _all: 1 } }])
        .mockResolvedValueOnce([
          { parentJobId: parent.id, status: 'COMPLETED', _count: { _all: 3 } },
          { parentJobId: parent.id, status: 'RUNNING', _count: { _all: 1 } },
          { parentJobId: parent.id, status: 'PENDING', _count: { _all: 6 } }
        ]),
      count: vi.fn().mockResolvedValue(0),
      findMany: vi
        .fn()
        .mockResolvedValueOnce([child])
        .mockResolvedValueOnce([parent])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ parentJobId: parent.id }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([parent])
    }
    const workerInstance = { findMany: vi.fn().mockResolvedValue([]) }

    const result = await getJobDashboard({ systemJob, workerInstance, archiveImport } as never)

    expect(result.activeCount).toBe(1)
    expect(result.queuedCount).toBe(0)
    expect(result.activeBatches).toEqual([
      expect.objectContaining({
        id: parent.id,
        status: 'RUNNING',
        progress: 30,
        totalCount: 10,
        completedCount: 3,
        remainingCount: 7,
        currentJob: expect.objectContaining({ id: child.id }),
        parentJob: expect.objectContaining({ id: parent.id })
      })
    ])
  })

  it('keeps a Pixiv batch visible while its remaining children are queued', async () => {
    const parent = jobRecord({
      id: 'tag-batch',
      type: 'PIXIV_TAG_ENRICHMENT',
      status: 'COMPLETED',
      progress: 100,
      payload: { mode: 'DISCOVER' }
    })
    const systemJob = {
      groupBy: vi
        .fn()
        .mockResolvedValueOnce([{ status: 'COMPLETED', _count: { _all: 1 } }])
        .mockResolvedValueOnce([
          { parentJobId: parent.id, status: 'COMPLETED', _count: { _all: 4 } },
          { parentJobId: parent.id, status: 'PENDING', _count: { _all: 6 } }
        ]),
      count: vi.fn().mockResolvedValue(0),
      findMany: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([parent])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ parentJobId: parent.id }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([parent])
    }
    const workerInstance = { findMany: vi.fn().mockResolvedValue([]) }

    const result = await getJobDashboard({ systemJob, workerInstance, archiveImport } as never)

    expect(result.queuedCount).toBe(1)
    expect(result.activeCount).toBe(0)
    expect(result.activeBatches[0]).toMatchObject({
      id: parent.id,
      status: 'PENDING',
      progress: 40,
      totalCount: 10,
      completedCount: 4,
      remainingCount: 6,
      currentJob: null
    })
  })

  it('returns an exact persisted failure-attention count and a bounded newest page', async () => {
    const failed = jobRecord({ id: 'failed-visible', status: 'FAILED', error: 'probe failed' })
    const systemJob = {
      groupBy: vi.fn().mockResolvedValue([{ status: 'FAILED', _count: { _all: 27 } }]),
      count: vi.fn().mockResolvedValue(27),
      findMany: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([failed])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([failed])
        .mockResolvedValueOnce([])
    }
    const workerInstance = { findMany: vi.fn().mockResolvedValue([]) }

    const result = await getJobDashboard({ systemJob, workerInstance, archiveImport } as never)

    expect(result.unacknowledgedFailureCount).toBe(27)
    expect(result.unacknowledgedFailures).toEqual([expect.objectContaining({ id: failed.id, status: 'FAILED' })])
    expect(systemJob.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        definitionVersion: { gte: 1 },
        status: 'FAILED',
        failureAcknowledgement: { is: null },
        NOT: expect.any(Object)
      })
    })
    expect(systemJob.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          AND: expect.arrayContaining([
            expect.objectContaining({ status: 'FAILED', failureAcknowledgement: { is: null } })
          ])
        },
        take: 10
      })
    )
  })
})
