import type { WorkerCapability } from '@pixishelf/job-contracts'
import { describe, expect, it, vi } from 'vitest'
import { PostgresQueueRepository, type QueueDatabase, type QueueSqlExecutor } from '../queue-repository.js'

const archiveImportCapability: WorkerCapability[] = [
  { jobType: 'ARCHIVE_IMPORT', executionLane: 'BACKGROUND_WRITER', definitionVersions: [1] }
]

describe('PostgresQueueRepository claim contract', () => {
  it('excludes all archive phase candidates with a pending cleanup intent', async () => {
    let candidateQuery = ''
    const transaction: QueueSqlExecutor = {
      $queryRawUnsafe: vi.fn(async (query: string) => {
        if (query.includes('SELECT job."id", job."status"')) candidateQuery = query
        return []
      }) as QueueSqlExecutor['$queryRawUnsafe'],
      $executeRawUnsafe: vi.fn().mockResolvedValue(0)
    }
    const database = {
      ...transaction,
      $transaction: (operation: (client: QueueSqlExecutor) => Promise<unknown>) => operation(transaction)
    } as QueueDatabase

    await expect(
      new PostgresQueueRepository(database).claim('queue-contract-worker', archiveImportCapability)
    ).resolves.toBeNull()

    expect(candidateQuery).toContain(`job."type" NOT IN ('ARCHIVE_IMPORT', 'ARCHIVE_DOWNLOAD', 'ARCHIVE_PUBLISH')`)
    expect(candidateQuery).toContain('FROM "archive_imports" AS archive_import')
    expect(candidateQuery).toContain('archive_import."systemJobId" = job."id"')
    expect(candidateQuery).toContain('archive_import."cleanupRequestedAt" IS NOT NULL')
  })

  it('cancels a queued download without consulting provider cooldowns', async () => {
    const query = vi.fn<QueueSqlExecutor['$queryRawUnsafe']>().mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT type')) return [{ type: 'ARCHIVE_DOWNLOAD' }]
      if (sql.includes('"cancelRequestedAt" = COALESCE')) {
        return [{ id: 'download-1', status: 'CANCELLED', attempt: 0, workerId: null }]
      }
      return []
    })
    const execute = vi.fn<QueueSqlExecutor['$executeRawUnsafe']>().mockResolvedValue(1)
    const transaction: QueueSqlExecutor = {
      $queryRawUnsafe: query as QueueSqlExecutor['$queryRawUnsafe'],
      $executeRawUnsafe: execute
    }
    const database: QueueDatabase = { ...transaction, $transaction: (operation) => operation(transaction) }

    await expect(new PostgresQueueRepository(database).requestCancellation('download-1')).resolves.toEqual({
      jobId: 'download-1',
      status: 'CANCELLED'
    })
    for (const [sql] of [...query.mock.calls, ...execute.mock.calls]) {
      expect(sql).not.toContain('archive_provider_throttles')
    }
  })

  it('returns the durable progress checkpoint with a claimed job', async () => {
    let claimQuery = ''
    const transaction: QueueSqlExecutor = {
      $queryRawUnsafe: vi.fn(async (query: string) => {
        if (query.includes('SELECT job."id", job."status"')) return [{ id: 'job-1', status: 'PENDING' }]
        if (query.includes('UPDATE "system_jobs"')) claimQuery = query
        return []
      }) as QueueSqlExecutor['$queryRawUnsafe'],
      $executeRawUnsafe: vi.fn().mockResolvedValue(0)
    }
    const database = {
      ...transaction,
      $transaction: (operation: (client: QueueSqlExecutor) => Promise<unknown>) => operation(transaction)
    } as QueueDatabase

    await expect(
      new PostgresQueueRepository(database).claim('queue-checkpoint-worker', archiveImportCapability)
    ).resolves.toBeNull()

    expect(claimQuery).toContain('"progressData"')
  })
})
