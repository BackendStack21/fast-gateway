'use strict'

/* eslint-disable no-useless-call */

const defaultProxyFactory = require('./lib/proxy-factory')
const restana = require('restana')
const { Readable } = require('stream')
const defaultProxyHandler = (req, res, url, proxy, proxyOpts) =>
  proxy(req, res, url, proxyOpts)
// restana's base HTTP methods, without "all"
const DEFAULT_METHODS = ['get', 'delete', 'patch', 'post', 'put', 'head', 'options']
const NOOP = (req, res) => {}
const PROXY_TYPES = ['http', 'lambda']
const registerWebSocketRoutes = require('./lib/ws-proxy')
const hasDotSegment = require('./lib/dot-segments')
const { createMatcher, bypassesRoute } = require('./lib/route-shadowing')
const defaultHooks = require('./lib/default-hooks')

const SLASH = 47

const gateway = (opts) => {
  let proxyFactory

  // releases the upstream connections of the proxies created by the gateway
  const closeProxies = []
  const createDefaultProxy = (...args) => {
    const { proxy, close } = defaultProxyFactory(...args)
    if (close) closeProxies.push(close)

    return proxy
  }

  if (opts.proxyFactory) {
    proxyFactory = (...args) => {
      const result = opts.proxyFactory(...args)
      return result === undefined ? createDefaultProxy(...args) : result
    }
  } else {
    proxyFactory = createDefaultProxy
  }

  opts = Object.assign(
    {
      middlewares: [],
      pathRegex: '/*',
      enableServicesEndpoint: true
    },
    opts
  )

  const router = opts.server || restana(opts.restana)

  // registering global middlewares
  opts.middlewares.forEach((middleware) => {
    router.use(middleware)
  })

  // registering services.json
  const services = opts.routes.map((route) => ({
    prefix:
      route.prefix instanceof RegExp ? route.prefix.toString() : route.prefix,
    docs: route.docs
  }))
  if (opts.enableServicesEndpoint) {
    router.get('/services.json', (req, res) => {
      res.statusCode = 200
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(services))
    })
  }

  // processing websocket routes
  const wsRoutes = opts.routes.filter(
    (route) => route.proxyType === 'websocket'
  )
  if (wsRoutes.length) {
    if (typeof router.getServer !== 'function') {
      throw new Error(
        'Unable to retrieve the HTTP server instance. ' +
          'If you are not using restana, make sure to provide an "app.getServer()" alternative method!'
      )
    }
    registerWebSocketRoutes({
      routes: wsRoutes,
      server: router.getServer()
    })
  }

  // matchers of the routes, by precedence
  const matchers = []

  // processing non-websocket routes
  opts.routes
    .filter((route) => route.proxyType !== 'websocket')
    .forEach((routeConfig) => {
      // route configs can be shared between routes or gateways, don't mutate them
      const route = Object.assign({}, routeConfig)

      if (undefined === route.prefixRewrite) {
        route.prefixRewrite = ''
      }

      // retrieve proxy type
      const { proxyType = 'http' } = route
      const isDefaultProxyType = PROXY_TYPES.includes(proxyType)
      if (!opts.proxyFactory && !isDefaultProxyType) {
        throw new Error(
          'Unsupported proxy type, expecting one of ' + PROXY_TYPES.toString()
        )
      }

      // retrieve default hooks for proxy
      const hooksForDefaultType = isDefaultProxyType
        ? defaultHooks[proxyType]
        : {}
      const { onRequestNoOp = NOOP, onResponse } = hooksForDefaultType

      // populating required NOOPS
      const hooks = route.hooks || {}
      route.hooks = Object.assign({}, hooks, {
        onRequest: hooks.onRequest || onRequestNoOp,
        onResponse: hooks.onResponse || onResponse
      })
      // custom proxy types have no default onResponse hook, the proxy
      // returned by the factory is the one delivering the response then
      if (!route.hooks.onResponse) delete route.hooks.onResponse

      // populating route middlewares
      route.middlewares = route.middlewares || []

      // populating pathRegex if missing
      route.pathRegex =
        route.pathRegex === undefined ? opts.pathRegex : route.pathRegex

      // instantiate route proxy
      const proxy = proxyFactory({ opts, route, proxyType })

      // route proxy handler function
      const proxyHandler = route.proxyHandler || defaultProxyHandler

      // populating timeout config, 0 disables the timeout
      route.timeout = route.timeout ?? opts.timeout

      // avoid a double slash between prefix and pathRegex, e.g. prefix: '/'
      let prefix = route.prefix
      if (
        typeof prefix === 'string' &&
        prefix.endsWith('/') &&
        typeof route.pathRegex === 'string' &&
        route.pathRegex.startsWith('/')
      ) {
        prefix = prefix.slice(0, -1)
      }

      // registering route handlers
      const methods = (route.methods || DEFAULT_METHODS).map((method) => method.toLowerCase())
      const path = prefix instanceof RegExp ? prefix : prefix + route.pathRegex

      const args = [
        // path
        path,
        // route middlewares
        ...route.middlewares,
        // route handler
        handler(route, prefix, proxy, proxyHandler, matchers, matchers.length)
      ]
      matchers.push(createMatcher(path, methods, [
        ...route.middlewares, hooks.onRequest, route.proxyHandler
      ]))

      methods.forEach((method) => {
        if (router[method]) {
          router[method].apply(router, args)
        }
      })
    })

  if (closeProxies.length) closeWithServer(router, closeProxies)

  return router
}

// server -> close functions, gateways can share the same server
const closeFunctions = new WeakMap()

const closeWithServer = (router, closeProxies) => {
  let server
  try {
    server = router.getServer?.()
  } catch (_) {
    // e.g. not available before listening
  }
  if (typeof server?.on !== 'function') return

  if (closeFunctions.has(server)) {
    closeFunctions.get(server).push(...closeProxies)
  } else {
    closeFunctions.set(server, closeProxies)
    server.on('close', () => closeProxies.forEach((close) => close()))
  }
}

// routes can be matched case-insensitively (e.g. restana's caseSensitive: false),
// so the prefix is stripped the same way
const stripPrefix = (url, prefix, prefixRewrite) => {
  if (url.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) {
    return url
  }

  // avoid a double slash when prefixRewrite ends with "/", e.g. '/api/'
  const rest = url.slice(prefix.length)

  return prefixRewrite.endsWith('/') && rest.startsWith('/')
    ? prefixRewrite + rest.slice(1)
    : prefixRewrite + rest
}

// URLSearchParams(object) joins repeated parameters (arrays) with commas,
// iterating [name, value] pairs makes it append each value instead
function * queryPairs () {
  for (const name in this) yield * pairsOf(name, this[name])
}

function * pairsOf (name, value) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      // "name[0][key]", otherwise items would be merged by the upstream
      yield * pairsOf(Array.isArray(item) || isPlainObject(item) ? `${name}[${index}]` : name, item)
    }
  } else if (isPlainObject(value)) {
    // "extended" query parsers (qs): name[key]=value
    for (const key of Object.keys(value)) yield * pairsOf(`${name}[${key}]`, value[key])
  } else {
    yield [name, value]
  }
}

const isPlainObject = (value) => {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)

  return prototype === null || prototype === Object.prototype
}

const toQueryString = (query, url) => {
  if (!query) return query

  const values = Object.values(query)
  // nothing to forward, avoids a trailing "?" in the upstream url
  if (values.length === 0 && !url.includes('?')) return null
  if (!values.some((value) => Array.isArray(value) || isPlainObject(value))) return query

  // still a plain object for hooks and custom proxy handlers
  return Object.defineProperty(
    Object.assign(Object.create(null), query),
    Symbol.iterator,
    { value: queryPairs }
  )
}

const handleError = async (err, req, res, next, hooks) => {
  const headersSent = res.headersSent
  const { onError } = hooks
  if (typeof onError === 'function') {
    try {
      await onError(err, req, res)
    } catch (_) {
      // onError hook failure must not suppress the original error
    }
  }

  if (headersSent) {
    // a partially sent response can't be turned into an error response
    if (!res.writableEnded) res.destroy()
  } else if (!res.headersSent) {
    // otherwise the onError hook already sent a response
    return next(err)
  }
}

// The proxy invokes onResponse outside of the request handler and does not
// wait for it: a failing hook would be an unhandled rejection (or an uncaught
// exception), and the client would never get a response.
const guardOnResponse = (onResponse, res, fail) => {
  // headers set before proxying, e.g. by middlewares
  const headerNames = res.getHeaderNames()

  return (req, res, response) => {
    const onFailure = async (err) => {
      try {
        // release the upstream
        if (response instanceof Readable) response.destroy()
        if (!res.headersSent) {
          // the upstream headers (content-length, content-encoding,
          // cache-control...) don't describe the error response
          res.getHeaderNames().forEach((name) => {
            if (!headerNames.includes(name)) res.removeHeader(name)
          })
        }

        await fail(err)
      } catch (_) {
        // e.g. the error handler of the server failed
        res.destroy()
      }
    }
    res[defaultHooks.FAIL] = onFailure

    return new Promise((resolve) => resolve(onResponse(req, res, response))).catch(onFailure)
  }
}

const handler = (route, prefix, proxy, proxyHandler, matchers, index) => async (req, res, next) => {
  const {
    urlRewrite,
    prefixRewrite,
    hooks,
    timeout,
    disableQsOverwrite
  } = route
  const { onRequest } = hooks

  // the proxy handler and the onResponse hook can both fail
  let failed = false
  const fail = (err) => {
    if (failed) return
    failed = true

    return handleError(err, req, res, next, hooks)
  }

  try {
    if (
      // absolute-form targets ("GET http://host/path"), some servers do route
      // them by path, but the URL would replace the target of the route
      req.url.charCodeAt(0) !== SLASH ||
      // the upstream would resolve dot segments, escaping the route prefix
      hasDotSegment(req.url) ||
      // the upstream would serve a path protected by another route
      bypassesRoute(req, matchers, index)
    ) {
      res.statusCode = 400
      res.end('Bad Request')

      return
    }

    if (typeof urlRewrite === 'function') {
      req.url = urlRewrite(req)
    } else if (typeof prefix === 'string') {
      req.url = stripPrefix(req.url, prefix, prefixRewrite)
    }

    // restana shares a frozen empty req.query when there is no query string
    if (req.query && Object.isFrozen(req.query)) {
      req.query = Object.create(null)
    } else if (!Object.hasOwn(req, 'query')) {
      // Express 5 parses the query string on every access, the changes made by
      // the onRequest hook would be lost
      Object.defineProperty(req, 'query', {
        value: req.query, writable: true, enumerable: true, configurable: true
      })
    }

    const shouldAbortProxy = await onRequest(req, res)
    if (!shouldAbortProxy) {
      const proxyOpts = Object.assign(
        {
          queryString: disableQsOverwrite
            ? null
            : toQueryString(req.query, req.url)
        },
        hooks,
        {
          request: Object.assign({}, hooks.request, {
            timeout: req.timeout ?? hooks.request?.timeout ?? timeout
          })
        }
      )
      if (hooks.onResponse) {
        proxyOpts.onResponse = guardOnResponse(hooks.onResponse, res, fail)
      }

      await proxyHandler(req, res, req.url, proxy, proxyOpts)
    }
  } catch (err) {
    return fail(err)
  }
}

module.exports = gateway
