# Introduction

[![tests](https://github.com/BackendStack21/fast-gateway/actions/workflows/tests.yaml/badge.svg)](https://github.com/BackendStack21/fast-gateway/actions/workflows/tests.yaml)
[![NPM version](https://badgen.net/npm/v/fast-gateway)](https://www.npmjs.com/package/fast-gateway)
[![NPM Total Downloads](https://badgen.net/npm/dt/fast-gateway)](https://www.npmjs.com/package/fast-gateway)
[![License](https://badgen.net/npm/license/fast-gateway)](https://www.npmjs.com/package/fast-gateway)
[![TypeScript support](https://badgen.net/npm/types/fast-gateway)](https://www.npmjs.com/package/fast-gateway)
[![Github stars](https://badgen.net/github/stars/jkyberneees/fast-gateway?icon=github)](https://github.com/jkyberneees/fast-gateway)

<img src="fast-gateway-logo.svg" width="400">

A super fast, framework agnostic Node.js API Gateway for the masses ❤️  
_Docker images: https://hub.docker.com/repository/docker/kyberneees/rproxy_

> Since v2.3.0, [AWS Lambda](https://www.youtube.com/watch?v=EBSdyoO3goc) proxying integration is supported via [`http-lambda-proxy`](https://www.npmjs.com/package/http-lambda-proxy) 🔥  
> Since v3.1.0, WebSockets proxying is supported via [`faye-websocket`](https://www.npmjs.com/package/faye-websocket) 🔥

Read more online:

- A “.js” API Gateway for the masses: https://itnext.io/a-js-api-gateway-for-the-masses-a12fdb9e961c

# Install

```js
npm i fast-gateway
```

> Requires Node.js 24 or newer. Upgrading from v5.x? See the v6.x Breaking Changes below.

# Usage

Next we describe two examples proxying HTTP and Lambda downstream services.

> For simplicity of reading, both examples are separated, however a single gateway configuration supports all routes configurations.

## HTTP proxying

### Gateway

```js
const gateway = require('fast-gateway')
const server = gateway({
  routes: [
    {
      prefix: '/service',
      target: 'http://127.0.0.1:3000',
    },
  ],
})

server.start(8080)
```

### Remote Service

```js
const service = require('restana')()
service.get('/get', (req, res) => res.send('Hello World!'))

service.start(3000)
```

## AWS Lambda proxying

### Gateway

```bash
npm i http-lambda-proxy
```

```js
const gateway = require('fast-gateway')
const server = gateway({
  routes: [
    {
      prefix: '/service',
      target: 'my-lambda-serverless-api',
      proxyType: 'lambda',
      proxyConfig: {
        region: 'eu-central-1',
      },
    },
  ],
})

server.start(8080)
```

> You might also want to read: [Setting AWS Credentials in Node.js](https://docs.aws.amazon.com/sdk-for-javascript/v2/developer-guide/setting-credentials-node.html)

### Function implementation

```js
const serverless = require('serverless-http')
const json = require('serverless-json-parser')
const restana = require('restana')

const service = restana()
service.use(json())

// routes
service.get('/get', (req, res) => {
  res.send({msg: 'Go Serverless!'})
})
service.post('/post', (req, res) => {
  res.send(req.body)
})

// export handler
module.exports.handler = serverless(service)
```

# Configuration options explained

```js
{
  // Optional server instance. Any HTTP framework that supports the following signature is compatible:
  // - server[HTTP_METHOD](pattern, [middleware1, middleware2,], handler)
  //
  // Known compatible frameworks: Restana, Express.js
  // If omitted, restana is used as default HTTP framework
  server,
  // Optional restana library configuration (https://www.npmjs.com/package/restana#configuration)
  // Please note that if "server" is provided, this settings are ignored.
  // Routes are matched case-sensitively, use { caseSensitive: false } to match them case-insensitively.
  restana: {},
  // Optional global middlewares in the format: (req, res, next) => next()
  // Default value: []
  middlewares: [],
  // Optional global value for routes "pathRegex". Default value: '/*'
  pathRegex: '/*',
  // Optional global requests timeout value (given in milliseconds). Default value: '0' (DISABLED)
  // Ignored if proxyType = 'lambda'
  timeout: 0,
  // Optional "target" value that overrides the routes "target" config value. Feature intended for testing purposes.
  targetOverride: "https://yourdev.api-gateway.com",
  // Optional "Proxy Factory" implementation, allows integration of custom proxying strategies.
  // Behavior:
  // - If it returns any value (e.g. a custom proxy), that value will be used directly.
  // - If it returns `undefined` (or does not return anything), the default factory from `fast-gateway` will be used as a fallback.
  // - If it returns `null`, no proxy will be used and the default factory will be skipped entirely.
  // Default: the built-in proxy factory from `fast-gateway`
  proxyFactory: ({ proxyType, opts, route }) => {...}
   // Optional toggle for exposing minimal documentation of registered services at `GET /services.json`
   // Default value: true
  enableServicesEndpoint: true

  // HTTP proxy
  routes: [{
    // Optional proxy type definition. Supported values: http, lambda
    // Modules:
    // - http: fast-proxy-lite
    // - lambda: http-lambda-proxy
    // Default value: http
    proxyType: 'http'
    // Optional proxy library configuration:
    // - fast-proxy-lite: https://www.npmjs.com/package/fast-proxy-lite#options
    // - http-lambda-proxy: https://www.npmjs.com/package/http-lambda-proxy#options
    // Default value: {}
    proxyConfig: {},
    // Optional proxy handler function. Default value: (req, res, url, proxy, proxyOpts) => proxy(req, res, url, proxyOpts)
    proxyHandler: () => {},
    // Optional path matching regex. Default value: '/*'
    // In order to disable the 'pathRegex' at all, you can use an empty string: ''. Please note, when prefix is instance of RegExp, this setting is ignored.
    pathRegex: '/*',
    // Optional service requests timeout value (given in milliseconds). Default value: '0' (DISABLED)
    // This setting apply only when proxyType = 'http'
    timeout: 0,
    // Route prefix, defined as string or as a RegExp instance.
    prefix: '/public',
    // Uses the raw request query string value instead of req.query. Default value: false
    // By default "req.query" is what gets forwarded: a query string set through "req.url" by urlRewrite
    // or the onRequest hook is only forwarded when this setting is enabled (or by updating "req.query").
    disableQsOverwrite: true,
    // Optional documentation configuration (unrestricted schema)
    docs: {
      name: 'Public Service',
      endpoint: '/api-docs',
      type: 'swagger'
    },
    // Optional "prefix rewrite" before request is forwarded, used literally. Default value: ''
    prefixRewrite: '',
    // Optional "url rewrite" hook. If defined, the prefixRewrite setting is ignored.
    urlRewrite: (req) => req.url,
    // Remote HTTP server URL to forward the request.
    // If proxyType = 'lambda', the value is the name of the Lambda function, version, or alias.
    target: 'http://localhost:3000',
    // Optional HTTP methods to limit the requests proxy to certain verbs only
    // Supported HTTP methods: ['GET', 'DELETE', 'PATCH', 'POST', 'PUT', 'HEAD', 'OPTIONS', 'TRACE']
    // 'TRACE' requires restana: { enableTrace: true }, methods the server does not support are ignored
    methods: ['GET', 'POST', ...],
    // Optional route level middlewares. Default value: []
    middlewares: [],
    // Optional proxy lifecycle hooks. Default value: {}
    hooks: {
      async onRequest (req, res) {
      //   // we can optionally reply from here if required
      //   res.end('Hello World!')
      //
      //   // we can optionally update the request query params from here if required
      //   req.query.category = 'js'
      //
      //   return true // truthy value returned will abort the request forwarding
      },
      onResponse (req, res, stream) {
        // do some post-processing here
        // ...
      },
      onError (err, req, res) {
        // called when the request pipeline throws (e.g., onRequest error, proxy failure)
        // hook failures are silently caught — the original error still propagates to the client
        // can be sync or async
      }

      // if proxyType= 'http', other options allowed https://www.npmjs.com/package/fast-proxy-lite#opts
    }
  }]
}
```

## Default hooks

For developers reference, default hooks implementation are located in `lib/default-hooks.js` file.

# The "_GET /services.json_" endpoint

Since version `1.3.5` the gateway exposes minimal documentation about registered services at: `GET /services.json`

Since version `4.2.0`, the `/services.json` route can be disabled by setting `enableServicesEndpoint: false` in the gateway options.

Example output:

```json
[
  {
    "prefix": "/public",
    "docs": {
      "name": "Public Service",
      "endpoint": "/swagger.json",
      "type": "swagger"
    }
  },
  {
    "prefix": "/admin"
  }
]
```

> NOTE: Please see `docs` configuration entry explained above.

# WebSockets

WebSockets proxying is supported since `v3.1.0`. Main considerations:

- The `faye-websocket` module dependency require to be installed:
  ```bash
  npm i faye-websocket
  ```
- WebSockets middlewares are not supported.
- The `targetOverride` option does not apply to WebSocket routes.
- WebSocketRoute configuration definition:

  ```ts
  interface WebSocketRoute {
    proxyType: 'websocket'
    // https://github.com/faye/faye-websocket-node#initialization-options
    proxyConfig?: {}
    // used as micromatch matcher pattern: https://www.npmjs.com/package/micromatch
    // prefix examples: '/graphql', '/ws-all/*', ['/rtp', '/rtp/*.flv'], '!/media/*.avi'
    // any of the array patterns can match: ['/a/**', '!/a/private/**'] doesn't exclude anything
    prefix: string | string[]
    target: string
    // upstream opening handshake timeout in milliseconds, 0 disables it. Default: 30000
    timeout?: number
    // https://github.com/faye/faye-websocket-node#subprotocol-negotiation
    subProtocols?: string[]
    hooks?: WebSocketHooks
  }

  interface WebSocketHooks {
    // "req" is the upgrade request: headers, cookies, origin...
    onOpen?: (ws: any, searchParams: URLSearchParams, req: IncomingMessage) => void | Promise<void>
  }
  ```

- Global and route middlewares don't run for WebSocket connections. Use the `onOpen` hook to authenticate them and to check the `Origin` header (browsers don't apply the same-origin policy to WebSockets). Throwing an error rejects the connection, `err.closeEventCode` sets the close code:

  ```js
  hooks: {
    onOpen (ws, searchParams, req) {
      if (req.headers.origin !== 'https://app.example.com') {
        throw Object.assign(new Error('Forbidden'), { closeEventCode: 4403 })
      }
    }
  }
  ```

- The client request headers are not forwarded to the upstream, use `proxyConfig.headers` to send static ones.
- Messages are relayed with backpressure: nothing is read from a peer while the other one is not consuming.
- Incomplete messages are buffered up to `proxyConfig.maxLength` bytes per connection, 64MB by default. Set a lower limit if your messages are small. Clients can't send more than 2MB before the `onOpen` hook resolves.
- Paths longer than 1024 characters match no route, and paths containing `.` or `..` segments in any encoded form get a `400` response, as HTTP routes do.

- The `/` route prefix is considered the default route.

## Configuration example

```js
gateway({
  routes: [
    {
      // ... other HTTP or WebSocket routes
    },
    {
      proxyType: 'websocket',
      prefix: '/echo',
      target: 'ws://ws.ifelse.io',
    },
  ],
}).start(PORT)
```

# Traffic Management

## Timeouts and Unavailability

We can restrict requests timeouts globally or at service level using the `timeout` configuration.

You can also define endpoints specific timeout using the property `timeout` of the request object, normally inside a middleware:

```js
req.timeout = 500 // define a 500ms timeout on a custom request.
```

> NOTE: You might want to also check https://www.npmjs.com/package/middleware-if-unless

## Circuit Breakers

By using the `proxyHandler` hook, developers can optionally intercept and modify the default gateway routing behavior right before the origin request is proxied to the remote service. Therefore, connecting advanced monitoring mechanisms like [Circuit Breakers](https://martinfowler.com/bliki/CircuitBreaker.html) is rather simple.

Please see the `demos/circuitbreaker.js` example for more details using the `opossum` library.

## Rate Limiting

[Rate limiting](https://en.wikipedia.org/wiki/Rate_limiting), as well many other gateway level features can be easily implemented using `fast-gateway`:

```js
const rateLimit = require('express-rate-limit')

gateway({
  middlewares: [
    // first acquire request IP
    (req, res, next) => {
      // behind a proxy you control, use the address it sets instead.
      // Don't trust x-forwarded-for, x-client-ip... otherwise: clients can send
      // a different value on each request to skip the limit
      req.ip = req.socket.remoteAddress
      return next()
    },
    // second enable rate limiter
    rateLimit({
      windowMs: 1 * 60 * 1000, // 1 minutes
      max: 60, // limit each IP to 60 requests per windowMs
      // restana has no "trust proxy" setting, the request IP is acquired above
      validate: { trustProxy: false, xForwardedForHeader: false },
      handler: (req, res) =>
        res.send('Too many requests, please try again later.', 429),
    }),
  ],

  // your downstream services
  routes: [
    {
      prefix: '/public',
      target: 'http://localhost:3000',
    },
    {
      // ...
    },
  ],
})
```

> In this example we have used the [express-rate-limit](https://www.npmjs.com/package/express-rate-limit) module.

# Security considerations

- **Encoded paths.** Routes match the path as it was received, but most upstreams decode it first. A request is rejected with `400` when its path, once normalized (percent-decoding, `;` parameters, repeated slashes, backslashes, fragments), belongs to another route: `/%61dmin/users` can't reach `/admin/users` through a catch-all `/` route, skipping the `/admin` middlewares. Register the most specific routes first. This only applies if the other route has `middlewares`, an `onRequest` or `onOpen` hook, or a `proxyHandler` that the matched one doesn't have: `/projects/group%2Fname` is accepted by a `/projects/:id` route registered after `/projects/:group/:name` if both use the same `auth` function.
- **Case sensitivity.** `/ADMIN/users` does not match an `/admin` route, but upstreams such as Express.js do serve it by default. If you combine protected routes with a catch-all one, use `restana: { caseSensitive: false }`.
- **Path syntax.** Encoded forms are recognized for RegExp prefixes and for the `/*`, `/:name`, `/:name.ext`, `/:name?` and `{/optional}` path syntaxes. A process warning is emitted for routes using any other one (groups, several parameters per segment), use a RegExp prefix instead.
- **Bare prefixes.** With `restana: { router: 'sequential' }`, `/admin/*` does not match `/admin`: a catch-all route gets it. The default router matches both.
- **Route middlewares protect a route, not an upstream.** Upstreams reachable through several routes have to be protected in all of them, or using global `middlewares`.
- **Host names don't isolate routes.** The hostnames hook only adds a prefix to the url: requests using any other `Host` can still use the prefix directly.
- **Timeouts are disabled by default**, set `timeout` so stalled upstreams don't hold client connections.

# Hostnames support

We can also implement hostnames support with fast-gateway, basically we translate hostnames to prefixes:

```js
...

// binding hostnames to prefixes
const hostnames2prefix = [{
  prefix: '/api',
  hostname: 'api.company.tld'
}]
// instantiate hostnames hook, this will prefix request urls according to data in hostnames2prefix
const hostnamesHook = require('fast-gateway/lib/hostnames-hook')(hostnames2prefix)

// separately instantiate and configure restana application
const app = restana()
const server = http.createServer((req, res) => {
  hostnamesHook(req, res, () => {
    return app(req, res)
  })
})

// gateway configuration
gateway({
  server: app, // injecting existing restana application
  routes: [{
    prefix: '/api',
    target: 'http://localhost:3000'
  }]
})

...
```

> Afterwards:  
> `curl --header "Host: api.company.tld:8080" http://127.0.0.1:8080/api-service-endpoint`

Using micromatch patterns as hostname value:

```js
const hostnames2prefix = [
  {
    prefix: '/admin',
    hostname: '*.admin.company.tld',
  },
  {
    prefix: '/services',
    hostname: ['services.company.tld', '*.services.company.tld'],
  },
]
```

For more details, please checkout the `basic-hostnames.js` demo.

# Caching

Caching support is provided by the `http-cache-middleware` module. https://www.npmjs.com/package/http-cache-middleware

## Introduction

Enabling proper caching strategies at gateway level will drastically reduce the latency of your system,
as it reduces network round-trips and remote services processing.  
We are talking here about improvements in response times from `X ms` to `~2ms`, as an example.

> We use the `http-cache-middleware` module to support gateway level caching. Read more about it: https://github.com/jkyberneees/http-cache-middleware

## Caching responses from all services

### Single node cache (memory)

```js
// cache middleware
const cache = require('http-cache-middleware')()
// enable http cache middleware
const gateway = require('fast-gateway')
const server = gateway({
  middlewares: [cache],
  routes: [...]
})
```

> Memory storage is recommended if there is only one gateway instance and you are not afraid of losing cache data.

### Multi nodes cache (redis)

```js
// redis setup
const CacheManager = require('cache-manager')
const redisStore = require('cache-manager-ioredis')
const redisCache = CacheManager.caching({
  store: redisStore,
  db: 0,
  host: 'localhost',
  port: 6379,
  ttl: 30
})

// cache middleware
const cache = require('http-cache-middleware')({
  stores: [redisCache]
})

// enable http cache middleware
const gateway = require('fast-gateway')
const server = gateway({
  middlewares: [cache],
  routes: [...]
})
```

> Required if there are more than one gateway instances

## Enabling caching on remote services

https://github.com/jkyberneees/http-cache-middleware#enabling-cache-for-service-endpoints

## Cache invalidation

https://github.com/jkyberneees/http-cache-middleware#invalidating-caches

## Custom cache keys

Cache keys are generated using: `req.method + req.url`, however, for indexing/segmenting requirements it makes sense to allow cache keys extensions.  
Unfortunately, this feature can't be implemented at remote service level, because the gateway needs to know the entire lookup key when a request
reaches the gateway.

For doing this, set `req.cacheAppendKey` in a middleware that runs **before** the cache middleware:

```js
const cache = require('http-cache-middleware')()

routes: [
  {
    prefix: '/users',
    target: 'http://localhost:3000',
    middlewares: [
      (req, res, next) => {
        req.cacheAppendKey = (req) => req.user.id // here cache key will be: req.method + req.url + ' ' + req.user.id
        return next()
      },
      cache,
    ],
  },
]
```

> In this example we also distinguish cache entries by `user.id`, very common case!

> The cache lookup happens when the cache middleware runs. If the cache is registered as a global middleware, route level middlewares run too late: set `req.cacheAppendKey` in a global middleware placed before it instead. Otherwise users would be served each other's cached responses.

## Disabling caching programmatically

You can also disable cache checks for certain requests programmatically:

```js
routes: [
  {
    prefix: '/users',
    target: 'http://localhost:3000',
    middlewares: [
      (req, res, next) => {
        req.cacheDisabled = true
        return next()
      },
      cache,
    ],
  },
]
```

> As with custom cache keys, `req.cacheDisabled` has to be set before the cache middleware runs.

# Related projects

- middleware-if-unless (https://www.npmjs.com/package/middleware-if-unless)
- fast-proxy-lite (https://www.npmjs.com/package/fast-proxy-lite)
- http-lambda-proxy (https://www.npmjs.com/package/http-lambda-proxy)
- restana (https://www.npmjs.com/package/restana)

# Benchmarks

https://github.com/jkyberneees/nodejs-proxy-benchmarks

# Sponsors

- (INACTIVE) Kindly sponsored by [ShareNow](https://www.share-now.com/), a company that promotes innovation!

# Support / Donate 💚

You can support the maintenance of this project:

- GitHub Sponsors: https://github.com/sponsors/BackendStack21

# Breaking Changes

## v7.x

- The `http-legacy` proxy type was removed, `fast-proxy` is archived. Use `http` instead, or a custom `proxyFactory` for HTTP/2 or `undici` upstreams.

No other configuration changes are required:

- Fixed a denial of service: a client resetting the connection after a WebSocket upgrade request that no route accepted crashed the process.
- HTTP and WebSocket requests with an encoded path that belongs to another route, whose middlewares or hooks would be skipped, get a `400` response, see [Security considerations](#security-considerations). So do absolute-form request targets (`GET http://host/path`) on servers routing them, e.g. Express.js.
- Lambda invocation and function errors get a generic `502` response (`503` if the function is missing or throttled). The details are reported as a process warning instead of being sent to the client. Errors of type `Handled` were a `200` response with an empty body, and are not passed to `onResponse` hooks anymore.
- The `content-length`, `transfer-encoding` and `connection` headers of lambda responses are ignored, the actual body defines them.
- Lambda responses with a `1xx` status code are an error.
- `proxyConfig.maxLength` of WebSocket routes applies to the messages of the clients too, not only to the upstream ones.
- Express.js: the changes made to `req.query` by the `onRequest` hook are forwarded, and so are nested values (`extended` query parser).
- `Connection: close` requests: server-sent events are not buffered anymore, and an upstream failing before the response was sent calls `onError` like any other failure.
- `gateway.close()` also closes the idle upstream connections.

## v6.1.x

No configuration changes are required, but error handling and the upgraded dependencies are stricter:

**Proxying ([fast-proxy-lite 1.2](https://github.com/BackendStack21/fast-proxy-lite#behavior))**

- Requests are rejected with `400` when the forwarded path starts with `//` (e.g. `/prefix//admin`), contains a backslash or control characters, when the method is not upper case, or when `urlRewrite` returns an absolute URL on another origin than the route `target`. `CONNECT` requests get a `405`.
- A `req.body` that can't be serialized gets a `400`. The `content-length` and `transfer-encoding` request headers are always set by the proxy.
- A `rewriteHeaders` hook that throws results in a `500` response and a process warning.

**Hooks**

- A failing `onResponse` hook (sync throw or rejected promise) calls `onError` and gets an error response without the upstream headers. Before, a rejected async hook was an unhandled rejection and the request was left hanging.
- `onError` is called at most once per request.
- Custom proxy types (`proxyFactory`) don't receive a no-op `onResponse` hook anymore when the route defines none: `proxyOpts.onResponse` is then `undefined`, and the proxy is expected to deliver the response.
- With the default `onResponse` hook on HTTP/2 gateways, the stream is reset when the upstream response fails midway. Custom hooks piping the response have to handle this themselves.
- `HEAD`, `204` and `304` responses are never buffered, they don't get a `content-length: 0` header anymore.

**Lambda**

- Lambda responses that can't be delivered (invalid status code, invalid header values, unexpected payloads, invocation errors without a status code) get a `500` or `502` response. Before, they crashed the process.

**Hostnames hook**

- The `:authority` pseudo-header is used for HTTP/2 requests. Host names longer than 253 characters match no entry.

**WebSockets**

- The `onOpen` hook receives the upgrade request as third argument.
- Messages are relayed with backpressure, and nothing is read from the client until the upstream connection is open.
- The upstream gets 30 seconds to complete the opening handshake (`timeout` route option), then the client is closed with code `4504`.
- Paths with `.` or `..` segments (also encoded) get a `400` response, paths longer than 1024 characters match no route.

**Caching ([http-cache-middleware 2](https://github.com/BackendStack21/http-cache-middleware))**

- The cache entry format changed, entries stored by v1 (e.g. in Redis) are ignored.
- `req.cacheAppendKey` values are appended after a space, and `x-cache-expire` patterns only support `*` (case-sensitive).
- `Cache-Control: no-store` is honored unless the response sets `x-cache-timeout`, and `s-maxage` takes precedence over `max-age`.
- The `set-cookie` and hop-by-hop headers are not stored with cached responses. `206` and incomplete responses are not cached.
- `deleteKeys` returns a promise.

**TypeScript**

- `gateway(opts)` requires its argument (it always did at runtime), and the `server` option no longer references the `Express` global namespace.

## v6.x

**Runtime**

- Node.js 24 or newer is required.
- [restana 7](https://github.com/BackendStack21/restana/blob/master/MIGRATION.md) is the default HTTP framework. Its trie router matches paths **case-sensitively**: `GET /Users` no longer matches a route with `prefix: '/users'`. Set `restana: { caseSensitive: false }` to keep the previous behavior.
- Errors handled by restana's default `errorHandler` respond with the standard status text, e.g. `{"code":404,"message":"Not Found"}` instead of `"Internal Server Error"`.

**Routing**

- Requests whose path contains `.` or `..` segments get a `400` response. This includes encoded (`%2e`, `%2f`, `%5c`), backslash and `;` parameter forms such as `/..;/`.
- The prefix is only stripped from the start of the URL.
- `prefixRewrite` is used literally, so `$&` and other replacement patterns are no longer expanded.
- `prefix: '/'` works as a catch-all route, and prefixes ending in `/` match nested paths. A `prefixRewrite` ending in `/` no longer produces `//`.

**Proxying**

- Chunked `Connection: close` responses over 1MB are streamed instead of rejected with `502`.
- A route's `timeout: 0` disables the global timeout. `hooks.request` is merged with the timeout instead of replacing it, and `req.timeout` takes precedence over `hooks.request.timeout`.
- Repeated query parameters (`?a=1&a=2`) are forwarded as-is. No trailing `?` is appended when there is no query string, and `proxyOpts.queryString` is then `null`.
- The routes and hooks passed to `gateway()` are no longer modified, so they can be shared between routes and gateways.
- If `onError` sends a response, `next(err)` is skipped. A response already partly sent when the error happened is destroyed.

**Hostnames hook**

- Hostnames are matched case-insensitively. Matchers are compiled when the hook is created, so later changes to the `hostname2prefix` array are not picked up.

**WebSockets**

- Close codes and reasons are relayed in both directions. When the upstream closes with a code that can't be relayed (1001, 1006, 1011), the client connection is dropped.
- Only the subprotocol agreed with the client is offered upstream, and the query string is forwarded unchanged.
- Messages sent while an async `onOpen` hook runs are queued and forwarded. Past 1MB of queued data, the client is closed with code `4413`.
- Upgrade requests that aren't WebSocket, or match no route, are ended.

## v3.x

- The `fast-proxy-lite` module is used by default to support `http` proxy type 🔥. This means, no `undici` or `http2` are supported by default.
- The old `fast-proxy` module is available under the `http-legacy` proxy type (removed in v7), but the module is not installed by default.
- Proxy configuration is now generalized under the `proxyConfig` property.

# Express.js v5 compatibility

Since `v5.0.0`, Express.js has introduced a breaking change that affects the compatibility with `fast-gateway`. Changes in [Path route matching syntax](https://expressjs.com/en/guide/migrating-5.html#path-syntax) require a minor adjustment in the gateway configuration.

Before:

```js
{
  prefix: '/public',
  // ...
}
```

After:

```js
{
  prefix: new RegExp('/public/.*'),
  urlRewrite: (req) => req.url.replace('/public', ''), // optional if you want to rewrite the URL
  // ...
}
```

Full example:

```js
'use strict'

const gateway = require('fast-gateway')
const express = require('express')
const PORT = process.env.PORT || 8080

gateway({
  server: express(),

  middlewares: [require('cors')(), require('helmet')()],

  routes: [
    {
      prefix: new RegExp('/public/.*'), // Express.js v5 requires a RegExp object
      //prefix: '/public', // Compatible with Express.js v4,

      urlRewrite: (req) => req.url.replace('/public', ''),
      target: 'http://localhost:3000',
      docs: {
        name: 'Public Service',
        endpoint: 'swagger.json',
        type: 'swagger',
      },
    },
    {
      prefix: new RegExp('/admin/.*'), // Express.js v5 requires a RegExp object
      //prefix: '/admin', // Compatible with Express.js v4,
      target: 'http://localhost:3001',
      middlewares: [
        /*
        require('express-jwt').expressjwt({
          secret: 'shhhhhhared-secret',
          algorithms: ['HS256'],
        }),
        */
      ],
    },
  ],
}).listen(PORT, () => {
  console.log(`API Gateway listening on ${PORT} port!`)
})

const service1 = require('restana')({})
service1
  .get('/hi', (req, res) => res.send('Hello World!'))
  .start(3000)
  .then(() => console.log('Public service listening on 3000 port!'))

const service2 = require('restana')({})
service2
  .get('/admin/users', (req, res) => res.send([]))
  .start(3001)
  .then(() => console.log('Admin service listening on 3001 port!'))
```
