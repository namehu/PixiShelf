// @vitest-environment node
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ handler: vi.fn(), checkRateLimit: vi.fn() }))
vi.mock('@/lib/auth', () => ({ auth: { handler: mocks.handler } }))
vi.mock('@/lib/rate-limit-server', () => ({ checkRateLimit: mocks.checkRateLimit }))

import { GET as get, POST as post } from '../[...all]/route'

const authCookies = [
  '__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax',
  '__Secure-better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax'
]

function mockResponse(status = 200) {
  const response = Response.json({ success: status === 200 }, { status })
  for (const cookie of authCookies) response.headers.append('Set-Cookie', cookie)
  mocks.handler.mockResolvedValue(response)
  return response
}

function request(path = '/api/auth/sign-out', method = 'POST') {
  return new NextRequest(`https://pixishelf.test${path}`, { method })
}

describe('Better Auth HTTP route', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.checkRateLimit.mockResolvedValue(true)
  })

  it('appends a host-only media ticket deletion without replacing the Better Auth cookies or body', async () => {
    mockResponse()
    const req = request('/api/auth/sign-out?entry=direct')
    const response = await post(req)
    expect(mocks.handler).toHaveBeenCalledExactlyOnceWith(req)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(response.headers.getSetCookie()).toEqual([
      ...authCookies,
      '__Secure-pixishelf-media=; Max-Age=0; Path=/_image; HttpOnly; Secure; SameSite=Lax'
    ])
  })

  it('does not add a cookie when sign-out fails', async () => {
    const original = mockResponse(403)
    const response = await post(request())
    expect(response).toBe(original)
    expect(response.headers.getSetCookie()).toEqual(authCookies)
  })

  it('does not change other successful POST responses', async () => {
    const original = mockResponse()
    const response = await post(request('/api/auth/sign-in/email'))
    expect(response).toBe(original)
    expect(response.headers.getSetCookie()).toEqual(authCookies)
  })

  it('leaves GET handling unchanged', async () => {
    const original = mockResponse()
    const response = await get(request('/api/auth/get-session', 'GET'))
    expect(response).toBe(original)
    expect(response.headers.getSetCookie()).toEqual(authCookies)
  })

  it('keeps the auth API rate limit before the POST handler', async () => {
    mocks.checkRateLimit.mockResolvedValue(false)
    const response = await post(request())
    expect(response.status).toBe(429)
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(mocks.checkRateLimit).toHaveBeenCalledExactlyOnceWith(10, 'auth-api')
    expect(mocks.handler).not.toHaveBeenCalled()
  })
})
