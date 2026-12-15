import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, get } from 'node:http'
import { pathToFileURL } from 'node:url'

const MEDIA_COOKIE = '__Secure-pixishelf-media'
const MAX_AGE = 5 * 60
const APP_TIMEOUT_MS = 2_000
// RFC 6265 cookie-octet; preserve the raw value, including any percent encoding.
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/

export function createMediaAuthServer(appOrigin) {
  let endpoint
  if (/^http:\/\/[^/?#@\\\s]+\/?$/i.test(appOrigin)) {
    try {
      endpoint = new URL('/api/internal/media-session', appOrigin)
    } catch {
      // Report a sanitized configuration error below.
    }
  }
  if (!endpoint) throw new Error('MEDIA_AUTH_APP_ORIGIN must be an HTTP origin')
  const key = randomBytes(32)
  const inFlight = new Map()
  const sign = (expires, session) => createHmac('sha256', key).update(`${expires}.${session}`).digest('base64url')

  function checkSession(session) {
    let pending = inFlight.get(session)
    if (!pending) {
      pending = new Promise((resolve) => {
        const upstream = get(
          endpoint,
          {
            agent: false,
            headers: { cookie: session },
            signal: AbortSignal.timeout(APP_TIMEOUT_MS)
          },
          (response) => {
            const status = response.statusCode
            resolve(status === 204 ? 204 : status === 401 || status === 403 ? 401 : 503)
            response.destroy() // Only the status matters; do not read or relay the body.
          }
        )
        upstream.once('error', () => resolve(503))
        upstream.once('close', () => resolve(503))
      })
        .then((status) => {
          if (status !== 204) return { status }
          const expires = Date.now() + MAX_AGE * 1_000
          const ticket = `${expires}.${sign(expires, session)}`
          return {
            status,
            cookie: `${MEDIA_COOKIE}=${ticket}; Max-Age=${MAX_AGE}; Path=/_image; HttpOnly; Secure; SameSite=Lax`
          }
        })
        .finally(() => inFlight.delete(session))
      inFlight.set(session, pending)
    }
    return pending
  }

  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    const { method, url } = request
    if (url === '/healthz') {
      return method === 'HEAD' ? response.writeHead(200).end() : response.writeHead(405, { Allow: 'HEAD' }).end()
    }

    const error = /^\/error\/([45]\d{2})$/.exec(url)
    if (url !== '/verify' && !error) return response.writeHead(404).end()
    if (method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end()
    if (error) return response.writeHead(Number(error[1])).end()

    const sessions = []
    const tickets = []
    for (const segment of (request.headers.cookie ?? '').split(';')) {
      const pair = segment.trim()
      const separator = pair.indexOf('=')
      const name = (separator === -1 ? pair : pair.slice(0, separator)).trim()
      const value = separator === -1 ? '' : pair.slice(separator + 1)
      if (name === 'better-auth.session_token' || name === '__Secure-better-auth.session_token') {
        sessions.push([name, value])
      } else if (name === MEDIA_COOKIE) {
        tickets.push(value)
      }
    }

    if (sessions.length !== 1 || !COOKIE_VALUE.test(sessions[0][1])) return response.writeHead(401).end()
    const session = sessions[0].join('=')
    if (tickets.length === 1) {
      const ticket = /^(\d+)\.([A-Za-z0-9_-]{43})$/.exec(tickets[0])
      if (
        ticket &&
        Number(ticket[1]) > Date.now() &&
        timingSafeEqual(Buffer.from(ticket[2]), Buffer.from(sign(ticket[1], session)))
      ) {
        return response.writeHead(204).end()
      }
    }

    const { status, cookie } = await checkSession(session)
    if (cookie) response.setHeader('Set-Cookie', cookie)
    response.writeHead(status).end()
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createMediaAuthServer(process.env.MEDIA_AUTH_APP_ORIGIN).listen(5432, '0.0.0.0')
}
