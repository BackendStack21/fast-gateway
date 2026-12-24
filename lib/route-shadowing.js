'use strict'

// Routers match the path as it was received, but most upstreams decode it,
// drop ";" path parameters and merge slashes before routing. "/%61dmin/users",
// "/admin%2fusers" and "/admin;x/users" don't match an "/admin" route: a
// catch-all route registered after it would forward them, skipping the
// middlewares and hooks (auth, rate limiting...) of the "/admin" route. So does
// "/admin#a": the fragment is part of the path for routers, but not forwarded.

const REWRITABLE = /[%;\\#]|\/\//

const decode = (path) => {
  if (!path.includes('%')) return path
  try {
    return decodeURIComponent(path)
  } catch (_) {
    // malformed or not UTF-8, decode what is safe to
    return path.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  }
}

// the path most upstreams would route
const canonicalPath = (path) =>
  REWRITABLE.test(path)
    ? decode(path.split('#', 1)[0]).replace(/\\/g, '/').replace(/;[^/]*/g, '').replace(/\/{2,}/g, '/')
    : path

const toRegExp = (pattern) => {
  const source = pattern.split('/').filter(Boolean).map((segment) => {
    if (segment[0] === '*') return '(?:/.*)?'
    if (segment[0] === ':') return segment.endsWith('?') ? '(?:/[^/]+)?' : '/[^/]+'

    return '/' + segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  })

  return new RegExp(`^${source.join('')}/?$`, 's')
}

/**
 * @param {string|RegExp} pattern route path, as registered in the router
 * @param {string[]} methods lower case HTTP methods of the route
 */
const createMatcher = (pattern, methods) => {
  let raw, canonical
  if (pattern instanceof RegExp) {
    // "g" and "y" regular expressions are stateful
    raw = canonical = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
  } else {
    raw = toRegExp(pattern)
    canonical = toRegExp(decode(pattern))
  }

  return {
    // the canonical path belongs to this route, but the router can't tell
    isBypassed: (path, canonicalPath) => canonical.test(canonicalPath) && !raw.test(path),
    // HEAD requests are also handled by GET routes
    handles: (method) => methods.includes(method) || (method === 'head' && methods.includes('get'))
  }
}

/**
 * Whether a request would have been handled by one of the given routes, the
 * ones having precedence over the matched one, if its path was normalized.
 */
const bypassesRoute = (req, matchers) => {
  if (matchers.length === 0) return false

  const path = req.url.split('?', 1)[0]
  const canonical = canonicalPath(path)
  if (canonical === path) return false

  const method = req.method.toLowerCase()

  return matchers.some((matcher) => matcher.handles(method) && matcher.isBypassed(path, canonical))
}

module.exports = { canonicalPath, createMatcher, bypassesRoute }
