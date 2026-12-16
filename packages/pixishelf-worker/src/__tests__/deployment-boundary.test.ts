import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { PRODUCTION_WORKER_CAPABILITIES } from '../production-capabilities.js'

const repositoryRoot = new URL('../../../..', import.meta.url)
// Git for Windows supplies the POSIX shell used by the container entrypoint tests.
const shell =
  process.platform === 'win32' ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/sh.exe') : '/bin/sh'
const shellPath = (value: string) =>
  value.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)

describe('Worker deployment boundary', () => {
  it.each(['--before', '--after', '--phase2-before', '--phase2-after', '--help'])(
    'runs the retirement audit %s without deploying migrations or running startup guards',
    (argument) => {
      const directory = mkdtempSync(join(tmpdir(), 'pixishelf-entrypoint-test-'))
      const auditPath = 'packages/pixishelf-db/maintenance/audit-background-task-retirement.mjs'
      try {
        // A distinct exit status also verifies that an audit blocker reaches Compose.
        writeFileSync(join(directory, 'node'), '#!/bin/sh\nprintf "%s\\n" "$*"\nexit 23\n', { mode: 0o755 })
        writeFileSync(join(directory, 'prisma'), '#!/bin/sh\nprintf "unexpected migration\\n"\nexit 99\n', {
          mode: 0o755
        })
        const result = spawnSync(
          shell,
          [shellPath(fileURLToPath(new URL('build/entrypoint.sh', repositoryRoot))), 'node', auditPath, argument],
          {
            env: { PATH: shellPath(directory) },
            encoding: 'utf8'
          }
        )
        expect(result.error).toBeUndefined()
        expect(result.status).toBe(23)
        expect(result.stdout).toBe(`${auditPath} ${argument}\n`)
        expect(result.stderr).toBe('')
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  )

  it('refuses automatic destructive migration when the phase two startup guard fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'pixishelf-contract-startup-'))
    try {
      writeFileSync(
        join(directory, 'node'),
        '#!/bin/sh\ncase "$1" in *audit-background-task-retirement.mjs) exit 23;; *) exit 0;; esac\n',
        { mode: 0o755 }
      )
      writeFileSync(join(directory, 'prisma'), '#!/bin/sh\nprintf "unexpected migration\\n"\nexit 99\n', {
        mode: 0o755
      })
      const result = spawnSync(
        shell,
        [shellPath(fileURLToPath(new URL('build/entrypoint.sh', repositoryRoot))), 'node', 'server.js'],
        { env: { PATH: shellPath(directory) }, encoding: 'utf8' }
      )
      expect(result.status).toBe(23)
      expect(result.stdout).not.toContain('Running database migrations')
      expect(result.stdout).not.toContain('unexpected migration')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it.each(['docker-compose.dev.yml', 'docker-compose.deploy.yml'])(
    'caps every long-running service at 10 MB x 5 in %s',
    (filename) => {
      const compose = readFileSync(new URL(`build/${filename}`, repositoryRoot), 'utf8')
      const services = ['postgres', 'app', 'worker', 'scheduler', 'imgproxy']
      for (const [index, service] of services.entries()) {
        const nextService = services[index + 1]
        const start = compose.indexOf(`  ${service}:`)
        const end = nextService ? compose.indexOf(`  ${nextService}:`, start) : compose.indexOf('\nvolumes:', start)
        const definition = compose.slice(start, end)
        expect(definition, service).toMatch(/driver: ['"]json-file['"]/)
        expect(definition, service).toMatch(/max-size: ['"]10m['"]/)
        expect(definition, service).toMatch(/max-file: ['"]5['"]/)
      }
    }
  )

  it.each(['docker-compose.dev.yml', 'docker-compose.deploy.yml'])(
    'does not ship the retired Thumbor service in %s',
    (filename) => {
      const compose = readFileSync(new URL(`build/${filename}`, repositoryRoot), 'utf8')
      expect(compose).not.toMatch(/^  thumbor:/m)
      expect(compose).not.toContain('NEXT_PUBLIC_THUMBOR_VIDEO_URL')
      expect(compose).not.toContain('THUMBOR_HOST_PORT')
      expect(compose).not.toContain('5433')
    }
  )

  it.each(['docker-compose.dev.yml', 'docker-compose.deploy.yml'])(
    'ships the general Worker as the only background consumer in %s',
    (filename) => {
      const compose = readFileSync(new URL(`build/${filename}`, repositoryRoot), 'utf8')
      expect(compose).not.toMatch(/^  archive-worker:/m)
      expect(compose).not.toContain('pixishelf-archive-worker')
      expect(compose).not.toContain('dist/archive-worker.cjs')
      expect(compose.match(/^  worker:/gm)).toHaveLength(1)
      const worker = compose.match(/^  worker:\r?\n([\s\S]*?)(?=^  [a-z][a-z0-9-]*:\r?$)/m)?.[0]
      expect(worker).toBeDefined()
      expect(worker).toMatch(/depends_on:\s*\r?\n\s+postgres:/)
      expect(worker).not.toMatch(/depends_on:\s*\r?\n\s+app:/)
      expect(worker).not.toContain('WORKER_DISPATCH_ENABLED')
      expect(worker).toContain('WORKER_QUEUE_TRANSACTION_MAX_WAIT_MS: ${WORKER_QUEUE_TRANSACTION_MAX_WAIT_MS:-5000}')
      expect(worker).toContain('WORKER_QUEUE_TRANSACTION_TIMEOUT_MS: ${WORKER_QUEUE_TRANSACTION_TIMEOUT_MS:-30000}')
      expect(worker).toContain(':/app/data:rw')
      expect(worker).toContain('stop_grace_period: 45s')
      expect(worker).toContain("cpus: '${WORKER_CPU_LIMIT:-1.0}'")
      expect(worker).toContain("mem_limit: '${WORKER_MEMORY_LIMIT:-2g}'")
      expect(worker).toContain("memswap_limit: '${WORKER_MEMORY_LIMIT:-2g}'")
      expect(worker).toMatch(/max-size: ['"]10m['"]/)
      expect(worker).toMatch(/max-file: ['"]5['"]/)
    }
  )

  it.each(['docker-compose.dev.yml', 'docker-compose.deploy.yml'])(
    'mounts the existing Pixiv data directory outside Next public with App read-only and Worker read-write in %s',
    (filename) => {
      const compose = readFileSync(new URL(`build/${filename}`, repositoryRoot), 'utf8')
      const app = compose.slice(compose.indexOf('  app:'), compose.indexOf('  worker:'))
      const worker = compose.slice(compose.indexOf('  worker:'), compose.indexOf('  scheduler:'))
      const containerPath = '/app/pixiv-data'
      const hostMount = '${PIXISHELF_PUBLIC_DATA_PATH:?PIXISHELF_PUBLIC_DATA_PATH is required}'

      expect(app).toContain(`PIXIV_DATA_STORAGE_PATH: ${containerPath}`)
      expect(app).toContain(`${hostMount}:${containerPath}:ro`)
      expect(worker).toContain(`PIXIV_DATA_ROOT: ${containerPath}`)
      expect(worker).toContain(`${hostMount}:${containerPath}:rw`)
      expect(compose).not.toContain('PIXIV_DATA_HOST_PATH')
      expect(compose).not.toContain('/app/packages/pixishelf/public/pixiv_data')
    }
  )

  it('builds and scans only the general Worker image after direct cutover', () => {
    const workflow = readFileSync(new URL('.github/workflows/build-and-deploy.yml', repositoryRoot), 'utf8')
    expect(workflow).toContain('file: ./build/worker.Dockerfile')
    expect(workflow).not.toContain('archive-worker.Dockerfile')
    expect(workflow).not.toContain('pixishelf-archive-worker')
    expect(workflow).not.toContain('ARCHIVE_WORKER_IMAGE_NAME')
    expect(workflow).not.toContain('worker-preview')
  })

  it('installs FFmpeg and FFprobe in the production Worker image', () => {
    const dockerfile = readFileSync(new URL('build/worker.Dockerfile', repositoryRoot), 'utf8')
    expect(dockerfile).toContain('COPY packages/pixishelf-job-executors')
    const productionStage = dockerfile.slice(dockerfile.indexOf('FROM node:20-alpine AS production'))
    expect(productionStage).toContain('apk add --no-cache openssl ffmpeg tini')
  })

  it('publishes both execution lanes from the sole production Worker', () => {
    expect(new Set(PRODUCTION_WORKER_CAPABILITIES.map(({ executionLane }) => executionLane))).toEqual(
      new Set(['ARCHIVE_RESOLVE', 'ARCHIVE_DOWNLOAD', 'BACKGROUND_WRITER'])
    )
    expect(PRODUCTION_WORKER_CAPABILITIES).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ jobType: 'ARCHIVE_RESOLVE_ITEM', executionLane: 'ARCHIVE_RESOLVE' }),
        expect.objectContaining({ jobType: 'ARCHIVE_UPLOADER_SCAN', executionLane: 'ARCHIVE_RESOLVE' }),
        expect.objectContaining({ jobType: 'ARCHIVE_IMPORT', executionLane: 'BACKGROUND_WRITER' }),
        expect.objectContaining({ jobType: 'ARCHIVE_MAINTENANCE', executionLane: 'BACKGROUND_WRITER' })
      ])
    )
  })

  it('removes every executable legacy consumer entrypoint', () => {
    const nextPackage = readFileSync(new URL('packages/pixishelf/package.json', repositoryRoot), 'utf8')
    for (const retiredPath of [
      'build/archive-worker.Dockerfile',
      'packages/pixishelf-archive-worker/package.json',
      'packages/pixishelf/services/archive/archive-worker.ts',
      'packages/pixishelf/services/archive/publisher.ts',
      'packages/pixishelf/services/archive/worker-control.ts',
      'packages/pixishelf/services/video-keyframe-worker.ts'
    ]) {
      expect(existsSync(new URL(retiredPath, repositoryRoot)), retiredPath).toBe(false)
    }
    expect(nextPackage).not.toContain('archive:worker')
  })

  it('ships the read-only production capability audit and documents it as a deployment gate', () => {
    const buildScript = readFileSync(new URL('packages/pixishelf-worker/scripts/build.mjs', repositoryRoot), 'utf8')
    const runbook = readFileSync(new URL('docs/operations/deployment.md', repositoryRoot), 'utf8')
    expect(buildScript).toContain("'capability-audit': 'src/capability-audit.ts'")
    expect(runbook).toContain('node dist/capability-audit.cjs')
  })

  it('guards normal App startup before migration while allowing the maintenance CLI to run directly', () => {
    const appEntrypoint = readFileSync(new URL('build/entrypoint.sh', repositoryRoot), 'utf8')
    const webDockerfile = readFileSync(new URL('build/Dockerfile', repositoryRoot), 'utf8')
    const maintenancePath = 'packages/pixishelf-db/maintenance/retire-legacy-fields.mjs'
    const bypass = appEntrypoint.indexOf(`if [ "$1" = "node" ] && [ "$2" = "${maintenancePath}" ]`)
    const guard = appEntrypoint.indexOf(`node ${maintenancePath} guard-startup`)
    const deploy = appEntrypoint.indexOf('prisma migrate deploy --schema=packages/pixishelf-db/prisma/schema.prisma')

    expect(bypass).toBeGreaterThan(-1)
    expect(appEntrypoint.slice(bypass, guard)).toContain('exec "$@"')
    expect(guard).toBeGreaterThan(bypass)
    expect(guard).toBeLessThan(deploy)
    expect(webDockerfile).toContain(
      'COPY --from=builder --chown=nextjs:nodejs /app/packages/pixishelf-db/maintenance ./packages/pixishelf-db/maintenance'
    )
    expect(webDockerfile).toContain(
      'COPY --from=builder --chown=nextjs:nodejs /app/packages/pixishelf-db/prisma ./packages/pixishelf-db/prisma'
    )
  })
})

describe('Production update script', () => {
  // Run the real Bash flow, but intercept Docker before any command can reach a daemon.
  function update(scenario: string, ...options: string[]) {
    const bash =
      process.platform === 'win32'
        ? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')
        : '/bin/bash'
    const script = shellPath(fileURLToPath(new URL('scripts/update-production.sh', repositoryRoot)))
    const harness = `
      docker() {
        shift 5 # compose --env-file FILE -f FILE
        echo "$*" >&2
        case "$*" in
          'config --services')
            echo postgres; echo app; echo worker
            if [[ $SCENARIO != standard ]]; then echo media-auth; fi ;;
          'ps --status running --services')
            # scheduler runs under a profile not listed by config --services.
            if [[ $SCENARIO != standard ]]; then echo scheduler; fi ;;
          'exec -T postgres '*to_regclass*) echo no ;;
          'exec -T postgres '*system_jobs*) echo 0 ;;
          'up '*" media-auth") if [[ $SCENARIO == unhealthy ]]; then return 23; fi ;;
          'images -q app') echo current ;;
          'images -q media-auth') if [[ $SCENARIO == stale ]]; then echo old; else echo current; fi ;;
        esac
      }
      source "$0" --compose-file "$0" --env-file "$0" "$@"
    `
    return spawnSync(bash, ['-c', harness, script, ...options], {
      env: { PATH: '/usr/bin:/bin', PIXISHELF_UPDATE_WAIT_TIMEOUT_SECONDS: '42', SCENARIO: scenario },
      encoding: 'utf8'
    })
  }

  it('waits for the optional gateway between App and Worker, then restores the running scheduler', () => {
    const result = update('gateway')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr.split('\n').filter((line) => /^(pull|stop|up|images) /.test(line))).toEqual([
      'pull app worker',
      'stop scheduler',
      'stop app worker',
      'up -d --force-recreate --wait --wait-timeout 42 app',
      'up -d --no-deps --pull never --wait --wait-timeout 42 media-auth',
      'images -q app',
      'images -q media-auth',
      'up -d --force-recreate --wait --wait-timeout 42 worker',
      'up -d scheduler',
      'images app worker media-auth'
    ])
    expect(result.stderr).toMatch(/capability-audit\.cjs\nup -d scheduler/)
  })

  it('skips an absent gateway and leaves a stopped scheduler alone', () => {
    const result = update('standard')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).not.toMatch(/media-auth|scheduler/)
    expect(result.stderr).toContain('images app worker')
  })

  it.each([
    ['unhealthy', 'start-media-auth', 23],
    ['stale', 'verify-media-auth-image', 1]
  ])('stops before Worker and scheduler if the gateway is %s', (scenario, phase, status) => {
    const result = update(scenario, '--no-pull')
    expect(result.status, result.stderr).toBe(status)
    expect(result.stderr).toContain(`Production update failed during phase: ${phase}`)
    expect(result.stderr).toContain('Scheduler remains stopped')
    expect(result.stderr).not.toMatch(/^pull |^up .* (worker|scheduler)$/m)
    expect(result.stdout).not.toContain('completed successfully')
  })
})
