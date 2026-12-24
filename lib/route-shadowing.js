'use strict'

// Routers match the path as it was received, but most upstreams decode it,
// drop ";" path parameters and merge slashes before routing. "/%61dmin/users",
// "/admin%2fusers" and "/admin;x/users" don't match an "/admin" route: a
// catch-all route registered after it would forward them, skipping the
// middlewares and hooks (auth, rate limiting...) of the "/admin" route. So does
// "/admin#a": the fragment is part of the path for routers, but not forwarded.

const REWRITABLE = /[%;\\#]|\/\//

// ASCII characters and UTF-8 sequences
const ENCODED = /%[0-7][\da-f]|%[cd][\da-f]%[89ab][\da-f]|%e[\da-f](?:%[89ab][\da-f]){2}|%f[0-4](?:%[89ab][\da-f]){3}/gi

const tryDecode = (value) => {
  try {
    return decodeURIComponent(value)
  } catch (_) {
    return undefined
  }
}

const decode = (path) => {
  if (!path.includes('%')) return path

  // malformed or not UTF-8, decode what is safe to
  return tryDecode(path) ?? path.replace(ENCODED, (sequence) => tryDecode(sequence) ?? sequence)
}

// the path most upstreams would route
const canonicalPath = (path) =>
  REWRITABLE.test(path)
    ? decode(path.split('#', 1)[0]).replace(/\\/g, '/').replace(/;[^/]*/g, '').replace(/\/{2,}/g, '/')
    : path

// path patterns of the restana routers and of Express.js:
// "/*", "/*name", "/:name", "/:name.json", "/:name?", "{/optional}"
const TOKEN = /[{}]|\/\*[^/{}]*|\/:[^/{}.?]*([^/{}?]*)(\??)|%[\da-f]{2}|[.*+?^$()|[\]\\]/gi
const UNSUPPORTED = /[()[\]|\\]|[^/{]:/

// Case-insensitive, as routers can be. An encoded character is another path for
// the case-sensitive ones though: "%c3" is not "%C3".
const toRegExp = (pattern) => {
  const compile = (hasGroups) => {
    const source = pattern
      .replace(/\/{2,}/g, '/')
      .replace(/\/$/, '')
      .replace(TOKEN, (token, suffix, optional) => {
        if (hasGroups && token === '{') return '(?:'
        if (hasGroups && token === '}') return ')?'
        if (token[0] === '%') return `(?-i:${token})`
        if (token[1] === '*') return '(?:/.*)?'
        if (token[1] === ':') {
          const param = '/[^/]+' + suffix.replace(/[^\w]/g, '\\$&')

          return optional ? `(?:${param})?` : param
        }

        return '\\' + token
      })

    return new RegExp(`^${source}/?$`, 'is')
  }

  try {
    return compile(true)
  } catch (_) {
    // unbalanced braces are plain characters
    return compile(false)
  }
}

/**
 * @param {string|RegExp} pattern route path, as registered in the router
 * @param {string[]} methods lower case HTTP methods of the route
 * @param {Function[]} guards functions that could reject the requests of the route
 */
const createMatcher = (pattern, methods, guards) => {
  guards = guards.filter(Boolean)

  // compiled on demand, most routes never need them
  let raw, canonical, exact
  const compile = () => {
    if (raw) return
    if (pattern instanceof RegExp) {
      // "g" and "y" regular expressions are stateful
      raw = canonical = exact = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
    } else {
      raw = toRegExp(pattern)
      canonical = toRegExp(decode(pattern))
      exact = new RegExp(canonical.source, 's')
    }
  }

  if (guards.length !== 0 && typeof pattern === 'string' && UNSUPPORTED.test(pattern)) {
    process.emitWarning(
      `Encoded forms of the "${pattern}" route path can't be recognized, they could reach other routes. Use a RegExp prefix instead.`
    )
  }

  return {
    guards,
    /**
     * @param {string} canonicalPath
     * @param {boolean} [caseSensitive]
     */
    isMatch: (canonicalPath, caseSensitive) => {
      compile()

      return (caseSensitive ? exact : canonical).test(canonicalPath)
    },
    // as received, not normalized
    isRawMatch: (path) => {
      compile()

      return raw.test(path)
    },
    // HEAD requests are also handled by GET routes
    handles: (method) => methods.includes(method) || methods.includes('all') || (method === 'head' && methods.includes('get'))
  }
}

/**
 * Whether a request would have been handled by another route if its path was
 * normalized, and that route has middlewares or hooks that the matched one
 * doesn't have.
 *
 * @param {object[]} matchers matchers of all the routes, by precedence
 * @param {number} index matched route
 */
const bypassesRoute = (req, matchers, index) => {
  const path = req.url.split('?', 1)[0]
  const canonical = canonicalPath(path)
  if (canonical === path) return false

  const { guards } = matchers[index]
  const isGuarded = (matcher) => !matcher.guards.every((guard) => guards.includes(guard))
  if (!matchers.some(isGuarded)) return false

  const method = req.method.toLowerCase()
  for (let i = 0; i < matchers.length; i++) {
    const matcher = matchers[i]
    if (!matcher.handles(method)) continue

    if (i === index) {
      // routes having less precedence don't matter
      if (matcher.isMatch(canonical)) return false
    } else if (i > index || !matcher.isRawMatch(path)) {
      if (!isGuarded(matcher)) {
        // nothing would be skipped, unless the router is case-sensitive
        if (matcher.isMatch(canonical, true)) return false
      } else if (matcher.isMatch(canonical)) {
        return true
      }
    }
  }

  return false
}

module.exports = { canonicalPath, createMatcher, bypassesRoute }
