import { auth } from '@/lib/auth'
import { toNextJsHandler } from 'better-auth/next-js'
import { checkRateLimit } from '@/lib/rate-limit-server'
import { NextRequest, NextResponse } from 'next/server'

const { GET: authGET, POST: authPOST } = toNextJsHandler(auth)

export async function POST(request: NextRequest) {
  if (!(await checkRateLimit(10, 'auth-api'))) {
    return new NextResponse('Too many requests', { status: 429 })
  }
  const response = await authPOST(request)
  if (request.nextUrl.pathname === '/api/auth/sign-out' && response.ok) {
    response.headers.append(
      'Set-Cookie',
      '__Secure-pixishelf-media=; Max-Age=0; Path=/_image; HttpOnly; Secure; SameSite=Lax'
    )
  }
  return response
}

export { authGET as GET }
