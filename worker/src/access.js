import { createRemoteJWKSet, jwtVerify } from 'jose'

const jwksCache = new Map()

function getJwks(teamDomain) {
  let jwks = jwksCache.get(teamDomain)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', teamDomain))
    jwksCache.set(teamDomain, jwks)
  }
  return jwks
}

export function getAccessAudiences(env) {
  return String(env.ACCESS_AUD || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
}

export function isAccessConfigured(env) {
  return Boolean(env.ACCESS_TEAM_DOMAIN && getAccessAudiences(env).length > 0)
}

export async function verifyAccessJwt(request, env) {
  if (!isAccessConfigured(env)) return { configured: false, payload: null }
  const token = request.headers.get('cf-access-jwt-assertion')
  if (!token) return { configured: true, payload: null, error: 'Missing Cloudflare Access token' }
  try {
    const audiences = getAccessAudiences(env)
    const { payload } = await jwtVerify(token, getJwks(env.ACCESS_TEAM_DOMAIN), {
      issuer: env.ACCESS_TEAM_DOMAIN,
      audience: audiences.length === 1 ? audiences[0] : audiences,
      algorithms: ['RS256'],
    })
    return { configured: true, payload }
  } catch {
    return { configured: true, payload: null, error: 'Invalid Cloudflare Access token' }
  }
}
