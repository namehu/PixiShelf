import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { createMediaAuthServer } from '../server.mjs'

const SESSION = '__Secure-better-auth.session_token=alice%2Btoken%3D'
const OTHER_SESSION = 'better-auth.session_token=bob.token'
const MEDIA = '__Secure-pixishelf-media'

async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}`
}

async function fixture(t, respond = (_request, response) => response.writeHead(204).end()) {
  const calls = []
  const appOrigin = await listen(
    t,
    createServer((request, response) => {
      calls.push({ method: request.method, url: request.url, headers: request.headers })
      respond(request, response)
    })
  )
  const gateway = createMediaAuthServer(appOrigin)
  const gatewayOrigin = await listen(t, gateway)
  const verify = (cookie, options = {}) =>
    fetch(`${gatewayOrigin}/verify`, {
      ...options,
      redirect: 'manual',
      headers: { ...(cookie ? { cookie } : {}), ...options.headers }
    })
  return { calls, appOrigin, gateway, gatewayOrigin, verify }
}

function assertDenied(response, status) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('set-cookie'), null)
}

function ticketFrom(response) {
  assert.equal(response.status, 204)
  const cookie = response.headers.get('set-cookie')
  assert.match(
    cookie,
    /^__Secure-pixishelf-media=\d+\.[A-Za-z0-9_-]{43}; Max-Age=300; Path=\/_image; HttpOnly; Secure; SameSite=Lax$/
  )
  return cookie.split(';')[0]
}

test('250 requests with the same session need only one App check', async (t) => {
  const { calls, verify } = await fixture(t, (_request, response) => {
    response.writeHead(204, { 'Set-Cookie': 'app-only=secret' }).end()
  })
  const cookies = `theme=dark; ${SESSION}; __Secure-better-auth.session_data=not-forwarded`
  const ticket = ticketFrom(
    await verify(`${cookies}; ${MEDIA}=old-ticket`, {
      headers: { authorization: 'Bearer not-forwarded', 'x-forwarded-uri': '/ignored?target=http://elsewhere' }
    })
  )
  for (let i = 1; i < 250; i++) {
    const response = await verify(`${cookies}; ${ticket}`)
    assert.equal(response.status, 204)
    assert.equal(response.headers.get('set-cookie'), null)
  }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].url, '/api/internal/media-session')
  assert.equal(calls[0].headers.cookie, SESSION)
  assert.equal(calls[0].headers.authorization, undefined)
  assert.equal(calls[0].headers['x-forwarded-uri'], undefined)
})

test('only concurrent checks for the same cookie share in-flight work', { timeout: 6_000 }, async (t) => {
  const count = 20
  let release
  const held = new Promise((resolve) => {
    release = resolve
  })
  let appArrivals = 0
  let bothSessionsReachedApp
  const appReady = new Promise((resolve) => {
    bothSessionsReachedApp = resolve
  })
  const { calls, gateway, verify } = await fixture(t, (request, response) => {
    if (++appArrivals === 2) bothSessionsReachedApp()
    held.then(() => response.writeHead(request.headers.cookie === SESSION ? 204 : 401).end())
  })
  const gatewayReady = new Promise((resolve) => {
    let arrivals = 0
    gateway.on('request', () => {
      if (++arrivals === count + 1) resolve()
    })
  })
  const requests = Array.from({ length: count }, () => verify(SESSION))
  const other = verify(OTHER_SESSION)
  await Promise.all([gatewayReady, appReady])
  release()
  const tickets = (await Promise.all(requests)).map(ticketFrom)
  assert.equal(new Set(tickets).size, 1)
  assertDenied(await other, 401)
  assert.deepEqual(calls.map(({ headers }) => headers.cookie).sort(), [SESSION, OTHER_SESSION].sort())

  ticketFrom(await verify(SESSION)) // No completed-session cache for a request without a ticket.
  assert.equal(calls.length, 3)
})

test('a ticket expires after five minutes, even if it was just used', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let appStatus = 204
  const { calls, verify } = await fixture(t, (_request, response) => response.writeHead(appStatus).end())
  const ticket = ticketFrom(await verify(SESSION))
  appStatus = 401
  now += 299_999
  const hit = await verify(`${SESSION}; ${ticket}`)
  assert.equal(hit.status, 204)
  assert.equal(hit.headers.get('set-cookie'), null)
  assert.equal(calls.length, 1)

  now++
  assertDenied(await verify(`${SESSION}; ${ticket}`), 401)
  assert.equal(calls.length, 2)
})

test('tampering or changing the exact session cookie requires a fresh App check', async (t) => {
  let appAcceptsAlice = true
  const { calls, verify } = await fixture(t, (request, response) => {
    const cookie = request.headers.cookie
    const allowed = (cookie === SESSION && appAcceptsAlice) || cookie === OTHER_SESSION
    response.writeHead(allowed ? 204 : 401).end()
  })
  const original = ticketFrom(await verify(SESSION))
  const [expiry, mac] = original.slice(MEDIA.length + 1).split('.')
  appAcceptsAlice = false
  assertDenied(await verify(`${SESSION}; ${MEDIA}=${expiry}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`), 401)
  assertDenied(await verify(`${SESSION}; ${MEDIA}=${Number(expiry) + 300_000}.${mac}`), 401)
  assertDenied(await verify(`${SESSION}; ${original}; ${original}`), 401)
  assertDenied(await verify(`${SESSION.replace('__Secure-', '')}; ${original}`), 401)
  assertDenied(await verify(`${SESSION.replace('%2B', '%2b')}; ${original}`), 401)
  const switched = ticketFrom(await verify(`${OTHER_SESSION}; ${original}`))
  assert.notEqual(switched, original)
  assert.equal((await verify(`${OTHER_SESSION}; ${switched}`)).status, 204)
  assert.equal(calls.length, 7)
  assert.equal(calls.at(-1).headers.cookie, OTHER_SESSION)
})

test('a new gateway instance does not accept old tickets without rechecking', async (t) => {
  let appStatus = 204
  const { appOrigin, calls, verify } = await fixture(t, (_request, response) => response.writeHead(appStatus).end())
  const ticket = ticketFrom(await verify(SESSION))
  const restarted = await listen(t, createMediaAuthServer(appOrigin))
  appStatus = 401
  assertDenied(await fetch(`${restarted}/verify`, { headers: { cookie: `${SESSION}; ${ticket}` } }), 401)
  assert.equal(calls.length, 2)
})

test('anonymous or ambiguous sessions cannot authorize', async (t) => {
  const { calls, gatewayOrigin, verify } = await fixture(t)
  const ticket = ticketFrom(await verify(SESSION))
  for (const cookie of [
    undefined,
    ticket,
    'better-auth.session_data=ignored',
    'better-auth.session_token=',
    `${SESSION}; ${SESSION}`,
    `${SESSION}; ${OTHER_SESSION}`,
    `${SESSION}; better-auth.session_token`,
    'better-auth.session_token=one,better-auth.session_token=two'
  ]) {
    assertDenied(await verify(cookie), 401)
  }
  assertDenied(await verify(SESSION, { method: 'POST' }), 405)
  assertDenied(await fetch(`${gatewayOrigin}/verify/anything`), 404)
  assert.equal(calls.length, 1)
})

test('health is HEAD-only and does not check or issue credentials', async (t) => {
  const { calls, gatewayOrigin } = await fixture(t)
  const url = `${gatewayOrigin}/healthz`
  const health = await fetch(url, { method: 'HEAD' })
  assert.equal(health.status, 200)
  assert.equal(health.headers.get('cache-control'), 'no-store')
  assert.equal(health.headers.get('set-cookie'), null)
  assert.equal(await health.text(), '')

  const getHealth = await fetch(url, { headers: { cookie: SESSION } })
  assertDenied(getHealth, 405)
  assert.equal(getHealth.headers.get('allow'), 'HEAD')
  assert.equal(calls.length, 0)
})

test('exact GET error paths preserve 4xx/5xx status without caching, credentials or a body', async (t) => {
  const { calls, gatewayOrigin } = await fixture(t)
  for (const status of [400, 418, 499, 500, 503, 599]) {
    const response = await fetch(`${gatewayOrigin}/error/${status}`, {
      headers: status === 503 ? { cookie: SESSION } : undefined
    })
    assertDenied(response, status)
    assert.equal(await response.text(), '')
  }
  for (const invalid of ['200', '399', '600', '40', '4xx', '0500', '5000', '503/', '503?extra=1', '%35%30%33']) {
    assertDenied(await fetch(`${gatewayOrigin}/error/${invalid}`), 404)
  }
  for (const method of ['HEAD', 'POST']) {
    const response = await fetch(`${gatewayOrigin}/error/503`, { method })
    assertDenied(response, 405)
    assert.equal(response.headers.get('allow'), 'GET')
  }
  assert.equal(calls.length, 0)
})

test('does not follow redirects or leak upstream headers and bodies; only 204 grants access', async (t) => {
  let appStatus
  const { calls, verify } = await fixture(t, (request, response) => {
    if (request.url === '/unexpected') return response.writeHead(204).end()
    response
      .writeHead(appStatus, {
        'Set-Cookie': 'upstream=secret',
        Location: '/unexpected',
        'X-Upstream-Secret': 'secret'
      })
      .end('private App body')
  })
  for (const [upstream, expected] of [
    [200, 503],
    [302, 503],
    [401, 401],
    [403, 401],
    [404, 503],
    [500, 503]
  ]) {
    appStatus = upstream
    const denied = await verify(SESSION)
    assertDenied(denied, expected)
    assert.equal(denied.headers.get('location'), null)
    assert.equal(denied.headers.get('x-upstream-secret'), null)
    assert.equal(await denied.text(), '')
  }
  assert.deepEqual(
    calls.map(({ url }) => url),
    Array(6).fill('/api/internal/media-session')
  )
})

test('network failure and timeout deny access and do not poison the next check', { timeout: 6_000 }, async (t) => {
  let attempt = 0
  const { calls, verify } = await fixture(t, (request, response) => {
    if (++attempt === 1) request.socket.destroy()
    if (attempt === 3) response.writeHead(204).end() // The second App request hangs.
  })
  assertDenied(await verify(OTHER_SESSION), 503)
  assertDenied(await verify(OTHER_SESSION), 503)
  ticketFrom(await verify(OTHER_SESSION))
  assert.equal(calls.length, 3)
})

test('invalid App origins fail startup without echoing configuration', () => {
  for (const origin of [
    undefined,
    '',
    'https://app',
    'http://user:secret@app',
    'http://app/path',
    'http://app/?query',
    'http://app/#fragment',
    'http://app:99999'
  ]) {
    assert.throws(() => createMediaAuthServer(origin), { message: 'MEDIA_AUTH_APP_ORIGIN must be an HTTP origin' })
  }
})
