'use strict'

const { describe, it, before, after } = require('node:test')
const expect = require('chai').expect
const express = require('express')
const http = require('http')
const net = require('net')
const { PassThrough } = require('stream')
const WebSocket = require('faye-websocket')
const fastGateway = require('../index')
const { http: http1 } = require('../lib/default-hooks')
const hasDotSegment = require('../lib/dot-segments')
const { bypassesRoute, canonicalPath, createMatcher } = require('../lib/route-shadowing')
const rawRequest = require('./raw-http')

const UPSTREAM_PORT = 9651
const target = `http://127.0.0.1:${UPSTREAM_PORT}`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('hardening', () => {
  let upstream
  const gateways = []
  const upstreamSockets = new Set()

  const start = async (opts, port) => {
    const gateway = fastGateway(opts)
    await gateway.start(port)
    gateways.push(gateway)

    return gateway
  }

  before(async () => {
    upstream = http.createServer((req, res) => {
      if (req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write('data: 1\n\n')
      } else if (req.url === '/aborted') {
        res.writeHead(200, { 'cache-control': 'public' })
        res.write('partial')
        setTimeout(() => res.destroy(), 20)
      } else {
        res.setHeader('content-type', 'text/plain')
        res.end('upstream ' + req.url)
      }
    })
    upstream.on('connection', (socket) => {
      upstreamSockets.add(socket)
      socket.on('close', () => upstreamSockets.delete(socket))
    })
    await new Promise((resolve) => upstream.listen(UPSTREAM_PORT, resolve))
  })

  after(async () => {
    for (const gateway of gateways) {
      gateway.getServer().closeAllConnections()
      await gateway.close()
    }
    upstream.closeAllConnections()
    await new Promise((resolve) => upstream.close(resolve))
  })

  describe('WebSocket upgrades', () => {
    const PORT = 9652
    let server, release
    const opened = []
    const pending = new Promise((resolve) => { release = resolve })
    const connect = (path) => new Promise((resolve) => {
      const ws = new WebSocket.Client(`ws://127.0.0.1:${PORT}${path}`)
      ws.on('close', (event) => resolve(event))
    })
    const headers = {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
    }

    before(async () => {
      const route = (prefix, onOpen) => ({
        proxyType: 'websocket', prefix, target: 'ws://127.0.0.1:1', hooks: { onOpen }
      })
      const gateway = await start({
        routes: [
          route('/ws/private/*', (ws, params, req) => {
            opened.push(['private', req.url])
            throw Object.assign(new Error('Unauthorized'), { closeEventCode: 4401 })
          }),
          route('/pending', () => pending),
          { proxyType: 'websocket', prefix: '/rooms/*/*', target: 'ws://127.0.0.1:1' },
          route('/rooms/*', () => { throw Object.assign(new Error('room'), { closeEventCode: 4002 }) }),
          route('!{/ws/**,/nope,/nope/**}', (ws, params, req) => {
            throw Object.assign(new Error('negated'), { closeEventCode: 4001 })
          }),
          route('/ws/**', (ws, params, req) => {
            opened.push(['public', req.url])
            throw Object.assign(new Error('public'), { closeEventCode: 4000 })
          })
        ]
      }, PORT)
      server = gateway.getServer()
    })

    it('a connection reset does not crash the process', () => {
      const requests = {
        unmatched: { method: 'GET', url: '/nope', headers },
        rejected: { method: 'GET', url: '/ws/a%2f..%2fb', headers },
        'not a WebSocket': { method: 'GET', url: '/ws/a', headers: { ...headers, upgrade: 'h2c' } }
      }
      for (const name in requests) {
        const socket = new PassThrough()
        server.emit('upgrade', requests[name], socket, Buffer.alloc(0))

        // it would be thrown without listeners
        expect(() => socket.emit('error', new Error('read ECONNRESET')), name).to.not.throw()
        expect(socket.destroyed, name).to.equal(true)
      }
    })

    it('survives clients resetting the connection', async () => {
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
      await Promise.all(Array.from({ length: 100 }, (_, i) => new Promise((resolve) => {
        const socket = net.connect(PORT, '127.0.0.1', () => {
          socket.write(`GET /nope HTTP/1.1\r\nHost: a\r\n${lines}\r\n`)
          setTimeout(() => socket.resetAndDestroy(), i % 4)
        })
        socket.on('error', () => {})
        socket.on('close', resolve)
      })))
      await sleep(50)

      expect((await connect('/ws/private/a')).code).to.equal(4401)
    })

    it('encoded paths do not bypass the onOpen hook of another route', async () => {
      opened.length = 0
      for (const path of ['/ws/%70rivate/a', '/ws/private%2fa', '/ws/private;v=1/a', '/ws//private/a']) {
        // failed handshake
        expect((await connect(path)).code, path).to.equal(1002)
      }
      expect(opened).to.deep.equal([])

      // "*" does not match names starting with a dot
      expect((await connect('/ws/%70rivate/%2ea')).code).to.equal(1002)

      for (const path of ['/ws/public/a', '/ws/%C3%A9', '/ws/a%2fb']) {
        expect((await connect(path)).code, path).to.equal(4000)
      }
    })

    it('encoded slashes are accepted when no onOpen hook is skipped', async () => {
      expect((await connect('/rooms/a%2Fb')).code).to.equal(4002)
    })

    it('encoded paths do not match negated prefixes', async () => {
      expect((await connect('/other/%61')).code).to.equal(4001)
      expect((await connect('/%6eope')).code).to.equal(1002)
      // names starting with a dot are excluded too
      expect((await connect('/nope/.a')).code).to.equal(1006)
      expect((await connect('/nop%65/.a')).code).to.equal(1002)
    })

    it('rejected upgrades do not leak the socket', async () => {
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
      const sockets = []
      const track = (socket) => sockets.push(socket)
      server.on('connection', track)
      const clients = ['/nope', '/ws/a%2f..%2fb'].map((path) => {
        const client = net.connect({ port: PORT, host: '127.0.0.1', allowHalfOpen: true }, () => {
          client.write(`GET ${path} HTTP/1.1\r\nHost: a\r\n${lines}\r\n`)
          // nobody reads it
          setTimeout(() => client.write('late'), 20)
        })

        return client.on('error', () => {})
      })
      await sleep(200)
      server.removeListener('connection', track)

      expect(sockets.map((socket) => socket.destroyed)).to.deep.equal([true, true])
      clients.forEach((client) => client.destroy())
    })

    it('incomplete messages count for the limit of queued data', async () => {
      const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')
      const client = net.connect(PORT, '127.0.0.1')
      client.on('error', () => {})
      client.write(`GET /pending HTTP/1.1\r\nHost: a\r\n${lines}\r\n`)
      // header of a 60MB message
      const header = Buffer.from([0x82, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
      header.writeUInt32BE(60 * 1024 * 1024, 6)
      client.write(header)
      let sent = 0
      const closed = new Promise((resolve) => client.on('close', () => resolve('closed')))
      client.resume()
      const timer = setInterval(() => {
        sent += 256 * 1024
        client.write(Buffer.alloc(256 * 1024))
      }, 5)

      expect(await Promise.race([closed, sleep(1500)])).to.equal('closed')
      clearInterval(timer)
      expect(sent).to.be.below(10 * 1024 * 1024)
    })

    it('empty messages count for the limit of queued messages', async () => {
      const ws = new WebSocket.Client(`ws://127.0.0.1:${PORT}/pending`)
      await new Promise((resolve) => ws.on('open', resolve))
      const closed = new Promise((resolve) => ws.on('close', resolve))
      for (let i = 0; i < 70000; i++) ws.send('')

      expect((await closed).code).to.equal(4413)
      release()
    })
  })

  describe('route shadowing', () => {
    const unauthorized = (req, res) => {
      res.statusCode = 401
      res.end()
    }
    const routes = [
      { prefix: '/admin', target, middlewares: [unauthorized] },
      { prefix: '/caf%C3%A9', target, middlewares: [unauthorized] },
      { prefix: '/tenants/:id', pathRegex: '/keys/:key?', target, middlewares: [unauthorized] },
      { prefix: /^\/internal\/.*/g, target, middlewares: [unauthorized] },
      { prefix: '/files', pathRegex: '/:name.json', target, middlewares: [unauthorized] },
      { prefix: '/readonly', target, methods: ['GET'], middlewares: [unauthorized] },
      { prefix: '/', target }
    ]
    const expectStatus = async (port, expected) => {
      for (const [target, statusCode] of expected) {
        const [method, path] = target.split(' ')
        expect((await rawRequest(port, path, { method })).statusCode, target).to.equal(statusCode)
      }
    }

    for (const [router, port] of [['trie', 9653], ['sequential', 9654]]) {
      it(`paths can't be encoded to skip the middlewares of a route (${router} router)`, async () => {
        await start({ restana: { router }, routes }, port)

        await expectStatus(port, [
          ['GET /admin/users', 401],
          ['GET /%61dmin/users', 400],
          ['GET /%41dmin/users', 400],
          ['GET /files/a.json', 401],
          ['GET /files/a%2Ejson', 400],
          ['GET /files/a%2Exml', 200],
          ['GET /admin%2fusers', 400],
          ['GET /admin%2Fusers?a=1', 400],
          ['GET /admin%5cusers', 400],
          ['GET /admin;v=1/users', 400],
          ['GET /%61dmin/%ff', 400],
          ['GET /%61dmin#a', 400],
          ['GET /admin#a', 400],
          ['GET /admin#?a=1', 400],
          ['GET //admin/users', 400],
          ['GET /caf%C3%A9/a', 401],
          // the sequential router is case-insensitive
          ['GET /caf%c3%a9/a', router === 'trie' ? 400 : 401],
          ['GET /c%61f%C3%A9/a%FF', 400],
          ['GET /caf%C3%A9;a%FF/a', 400],
          ['GET /tenants/1/keys/2', 401],
          ['GET /tenants/1/%6beys/2', 400],
          ['GET /%69nternal/a', 400],
          ['HEAD /%72eadonly/a', 400],
          ['POST /%72eadonly/a', 200]
        ])
      })

      it(`other encoded paths are forwarded (${router} router)`, async () => {
        for (const path of ['/users/a%2Fb', '/users;v=1/a', '/a%20b', '/%7Euser', '/a//b', '/100%25', '/q?a=/%61dmin']) {
          const response = await rawRequest(port, path)

          expect(response.statusCode, path).to.equal(200)
          expect(response.body.toLowerCase()).to.include('upstream ' + path.split('?')[0].toLowerCase())
        }
      })
    }

    const nextRoute = async (prefix, path, router, opts) => {
      const gateway = fastGateway({
        ...opts,
        restana: { router },
        routes: [{ prefix, target, middlewares: [unauthorized], ...opts }, { prefix: '/', target }]
      })
      await gateway.start(9660)
      try {
        return (await rawRequest(9660, path)).statusCode
      } finally {
        await gateway.close()
      }
    }

    it('case-insensitive routing', async () => {
      for (const [path, statusCode] of [['/ADMIN/a', 401], ['/%41DMIN/a', 400], ['/ADMIN%2fa', 400], ['/ADMIN;a/a', 400], ['/%61dmin/a', 400]]) {
        expect(await nextRoute('/Admin', path, 'sequential'), path).to.equal(statusCode)
      }
    })

    it('mixed case paths of other routes are not rejected', async () => {
      expect(await nextRoute('/admin', '/Admin/a%20b', 'trie')).to.equal(200)
    })

    it('routes accepting all methods', async () => {
      expect(await nextRoute('/admin', '/%61dmin/a', 'trie', { methods: ['ALL'] })).to.equal(400)
    })

    it('the route having precedence decides', () => {
      const matcher = (pattern, guards = [], methods = ['get']) => createMatcher(pattern, methods, guards)
      const bypassed = (url, matchers, index) => bypassesRoute({ method: 'GET', url }, matchers, index)
      const auth = [unauthorized]

      // "/Admin" and "/admin" can be different routes
      expect(bypassed('/%61dmin/a', [matcher('/Admin/*'), matcher('/admin/*', auth), matcher('/*')], 2)).to.equal(true)
      expect(bypassed('/%61dmin/a', [matcher('/admin/*'), matcher('/admin/*', auth), matcher('/*')], 2)).to.equal(false)
      // "/a/b/c" matches no route
      expect(bypassed('/a/b%2Fc', [matcher('/a/:id'), matcher('/x', auth)], 0)).to.equal(false)
      expect(bypassed('/a/b%2Fc', [matcher('/a/:id'), matcher('/a/b/*', auth, ['post'])], 0)).to.equal(false)
    })

    it('route path syntaxes', () => {
      const bypassed = (pattern, path) => bypassesRoute(
        { method: 'GET', url: path },
        [createMatcher(pattern, ['get'], [unauthorized]), createMatcher('/*', ['get'], [])],
        1
      )

      expect(bypassed('/admin{/*splat}', '/%61dmin')).to.equal(true)
      expect(bypassed('/admin{/*splat}', '/%61dmin/a/b')).to.equal(true)
      expect(bypassed('/admin{/:id}/keys', '/%61dmin/keys')).to.equal(true)
      expect(bypassed('/admin{/:id}/keys', '/admins/%61')).to.equal(false)
      expect(bypassed('/a.b/:id.tar.gz', '/a%2eb/c.tar.gz')).to.equal(true)
      expect(bypassed('/a{b', '/%61{b')).to.equal(true)
      expect(bypassed('/a.b/:id.tar.gz', '/axb/c%2etar.gz')).to.equal(false)
    })

    it('warns about the syntaxes that are not supported', async () => {
      const warning = new Promise((resolve) => process.once('warning', resolve))
      createMatcher('/(admin|root)/*', ['get'], [unauthorized])

      expect((await warning).message).to.include('"/(admin|root)/*"')
    })

    it('encoded slashes are accepted when no middleware is skipped', async () => {
      const auth = (req, res, next) => next()
      const rateLimit = (req, res, next) => next()
      const gateway = fastGateway({
        routes: [
          { prefix: '/plain/:a/:b', target },
          { prefix: '/same/:a/:b', target, middlewares: [auth] },
          { prefix: '/more/:a/:b', target, middlewares: [auth, rateLimit] },
          { prefix: '/hook/:a/:b', target, hooks: { onRequest: () => {} } },
          { prefix: '/handler/:a/:b', target, proxyHandler: (req, res, url, proxy, opts) => proxy(req, res, url, opts) },
          { prefix: '/:type/:id', pathRegex: '', target, middlewares: [auth] }
        ]
      })
      await gateway.start(9660)
      try {
        await expectStatus(9660, [
          ['GET /plain/a%2Fb', 200],
          ['GET /same/a%2Fb', 200],
          ['GET /more/a%2Fb', 400],
          ['GET /hook/a%2Fb', 400],
          ['GET /handler/a%2Fb', 400]
        ])
      } finally {
        await gateway.close()
      }
    })

    it('routes registered after the matched one are protected too', async () => {
      const gateway = fastGateway({
        routes: [
          { prefix: '/users/:id', pathRegex: '', target },
          { prefix: '/users/:id/secrets', target, middlewares: [unauthorized] },
          { prefix: '/open', target },
          { prefix: '/open/admin', target, middlewares: [unauthorized] },
          { prefix: '/projects/:group/:name', target },
          { prefix: '/projects/:id', pathRegex: '', target },
          { prefix: '/reports/:id', pathRegex: '', target },
          { prefix: '/', target, middlewares: [unauthorized] }
        ]
      })
      await gateway.start(9660)
      try {
        await expectStatus(9660, [
          ['GET /users/1/secrets/a', 401],
          ['GET /users/1%2Fsecrets%2Fa', 400],
          // the last route
          ['GET /reports/1/2', 401],
          ['GET /reports/1%2F2', 400],
          ['GET /reports/1%202', 200],
          // "/projects/a/b" is not protected
          ['GET /projects/a%2Fb', 200],
          // the first route has precedence, encoded or not
          ['GET /open/admin/a', 200],
          ['GET /open/%61dmin/a', 200]
        ])
      } finally {
        await gateway.close()
      }
    })

    it('canonicalPath', () => {
      expect(canonicalPath('/a/b')).to.equal('/a/b')
      expect(canonicalPath('/%61;x=1/%2f/b\\c')).to.equal('/a/b/c')
      expect(canonicalPath('/a%23b#c')).to.equal('/a#b')
      expect(canonicalPath('/%61/%ff')).to.equal('/a/%ff')
      expect(canonicalPath('/%C3%A9%ff%e2%82%ac%ed%a0%80')).to.equal('/é%ff€%ed%a0%80')
    })
  })

  describe('request target', () => {
    it('absolute-form targets are not forwarded', async () => {
      const app = express()
      const forwarded = []
      fastGateway({
        server: app,
        enableServicesEndpoint: false,
        pathRegex: '',
        routes: [{
          prefix: '/svc',
          target,
          proxyHandler: (req, res, url) => {
            forwarded.push(url)
            res.end()
          }
        }]
      })
      const server = await new Promise((resolve) => {
        const server = app.listen(9655, () => resolve(server))
      })

      // express routes them by path
      expect((await rawRequest(9655, 'http://169.254.169.254/svc')).statusCode).to.equal(400)
      expect((await rawRequest(9655, '/svc')).statusCode).to.equal(200)
      expect(forwarded).to.deep.equal([''])
      await new Promise((resolve) => server.close(resolve))
    })

    it('the fragment is not part of the path', () => {
      expect(hasDotSegment('/a/..#b')).to.equal(true)
      expect(hasDotSegment('/a#/../b')).to.equal(false)
      expect(hasDotSegment('/a?b=/../c#d')).to.equal(false)
    })
  })

  describe('Express.js query strings', () => {
    let server
    before(async () => {
      const app = express()
      app.set('query parser', 'extended')
      fastGateway({
        server: app,
        enableServicesEndpoint: false,
        pathRegex: '/*path',
        routes: [{
          prefix: '/hook',
          target,
          hooks: {
            onRequest: (req) => {
              delete req.query.admin
              req.query.added = '1'
            }
          }
        }, { prefix: '/svc', target }]
      })
      server = await new Promise((resolve) => {
        const server = app.listen(9659, () => resolve(server))
      })
    })
    after(() => new Promise((resolve) => server.close(resolve)))

    it('changes made by the onRequest hook are forwarded', async () => {
      expect((await rawRequest(9659, '/hook/a?admin=1&b=2')).body).to.equal('upstream /a?b=2&added=1')
    })

    it('nested values are forwarded', async () => {
      const search = async (search) =>
        decodeURIComponent((await rawRequest(9659, '/svc/a?' + search)).body.split('?')[1])

      expect(await search('f[a]=1&f[b][c]=2&d=3')).to.equal('f[a]=1&f[b][c]=2&d=3')
      expect(await search('f[a]=1&f[a]=2')).to.equal('f[a]=1&f[a]=2')
      expect(await search('f[0][a]=1&f[1][a]=2')).to.equal('f[0][a]=1&f[1][a]=2')
      expect(await search('a[toString]=1')).to.equal('a[toString]=1')
    })
  })

  describe('responses to (Connection: close) requests', () => {
    const errors = []

    before(() => start({
      routes: [{
        prefix: '/svc',
        target,
        hooks: {
          rewriteHeaders: (headers) => ({ ...headers, 'x-added': '1' }),
          onError: (err) => { errors.push(err.code) }
        }
      }]
    }, 9656))

    it('server-sent events are not buffered', async () => {
      const data = await new Promise((resolve, reject) => {
        const req = http.get({ port: 9656, path: '/svc/events', headers: { Connection: 'close' } }, (res) => {
          res.once('data', (chunk) => {
            resolve(chunk.toString())
            req.destroy()
          })
        })
        req.setTimeout(1000, () => reject(new Error('no event received')))
        req.on('error', () => {})
      })

      expect(data).to.equal('data: 1\n\n')
    })

    it('a failed upstream response is an error like any other', async () => {
      const response = await rawRequest(9656, '/svc/aborted')

      expect(response.statusCode).to.equal(500)
      expect(response.body).to.not.include('aborted')
      expect(response.headers['cache-control']).to.equal(undefined)
      expect(response.headers['x-added']).to.equal(undefined)
      expect(errors).to.deep.equal(['ECONNRESET'])
    })
  })

  describe('lambda', () => {
    const PORT = 9657
    const warnings = []
    const onWarning = (warning) => warnings.push(warning.message)
    const lambdaRoute = (prefix, err, response, extra) => ({
      prefix,
      proxyType: 'lambda',
      target: 'a-function',
      proxyConfig: { lambdaProxy: (params, cb) => setImmediate(() => cb(err, response)) },
      ...extra
    })
    const payload = (Payload) => ({ StatusCode: 200, Payload: JSON.stringify(Payload) })
    const failure = (FunctionError) => ({
      ...payload({ errorType: 'Error', errorMessage: 'connect ECONNREFUSED 10.0.0.7:5432' }), FunctionError
    })

    before(async () => {
      process.on('warning', onWarning)
      const headers = { 'Content-Length': '3', 'Transfer-Encoding': 'chunked', connection: 'keep-alive', 'x-a': '1' }
      await start({
        routes: [
          lambdaRoute('/denied', Object.assign(
            new Error('User: arn:aws:sts::1:assumed-role/gw is not authorized'), { statusCode: 403 }
          )),
          lambdaRoute('/missing', new Error('Function not found: arn:aws:lambda:eu:1:function:a')),
          lambdaRoute('/throttled', Object.assign(new Error('Rate exceeded'), { statusCode: 429 })),
          lambdaRoute('/unhandled', null, failure('Unhandled')),
          lambdaRoute('/handled', null, failure('Handled')),
          lambdaRoute('/interim', null, payload({ statusCode: 100, body: 'abcdef' })),
          lambdaRoute('/length', null, payload({ headers, body: 'abcdef' })),
          lambdaRoute('/hook', null, payload({ headers, body: 'abcdef' }), {
            hooks: { rewriteHeaders: (headers) => ({ ...headers, 'x-b': '2' }) }
          })
        ]
      }, PORT)
    })

    after(() => process.removeListener('warning', onWarning))

    it('failures are not disclosed to clients', async () => {
      const expected = {
        '/denied': [502, 'Bad Gateway'],
        '/missing': [503, 'Service Unavailable'],
        '/throttled': [503, 'Service Unavailable'],
        '/unhandled': [502, 'Bad Gateway'],
        '/handled': [502, 'Bad Gateway']
      }
      for (const path in expected) {
        const { statusCode, body } = await rawRequest(PORT, path)

        expect([statusCode, body], path).to.deep.equal(expected[path])
      }
      // the operator gets the details
      expect(warnings.join()).to.include('assumed-role').and.to.include('10.0.0.7')
    })

    it('interim status codes are not sent as the final response', async () => {
      const { statusCode, body } = await rawRequest(PORT, '/interim')

      expect(statusCode).to.equal(500)
      expect(body).to.not.include('abcdef')
    })

    it('responses are framed using the actual body', async () => {
      for (const path of ['/length', '/hook']) {
        const { headers, body } = await rawRequest(PORT, path)

        expect(headers['content-length'], path).to.equal('6')
        expect(headers['transfer-encoding'], path).to.equal(undefined)
        expect(headers['x-a'], path).to.equal('1')
        expect(body, path).to.equal('abcdef')
      }
      expect((await rawRequest(PORT, '/hook')).headers['x-b']).to.equal('2')
      expect((await rawRequest(PORT, '/length', { method: 'HEAD' })).headers['content-length']).to.equal('3')
    })
  })

  it('a failed upstream response is handled if the hook does not return the promise', async () => {
    const errors = []
    const hook = (extra) => ({
      onResponse: (req, res, stream) => { http1.onResponse(req, res, stream) },
      ...extra
    })
    await start({
      routes: [
        { prefix: '/a', target, hooks: hook({ onError: (err) => { errors.push(err.code) } }) },
        // no gateway hooks at all
        { prefix: '/b', target, proxyHandler: (req, res, url, proxy) => proxy(req, res, url, hook()) }
      ]
    }, 9661)

    for (const prefix of ['/a', '/b']) {
      const { statusCode, body } = await rawRequest(9661, prefix + '/aborted')

      expect(statusCode, prefix).to.equal(500)
      expect(body, prefix).to.not.include('aborted')
    }
    expect(errors).to.deep.equal(['ECONNRESET'])
  })

  it('gateways can share a server', async () => {
    const server = http.createServer()
    const getServer = () => server
    const app = (getServer) => Object.assign(express(), { getServer })
    for (let i = 0; i < 12; i++) fastGateway({ server: app(getServer), pathRegex: '', routes: [{ prefix: '/svc', target }] })

    expect(server.listenerCount('close')).to.equal(1)
    server.emit('close')

    for (const getServer of [() => { throw new Error('not started') }, () => ({}), () => undefined]) {
      expect(() => fastGateway({ server: app(getServer), pathRegex: '', routes: [{ prefix: '/svc', target }] })).to.not.throw()
    }
  })

  it('closing the gateway releases the upstream connections', async () => {
    const gateway = fastGateway({ routes: [{ prefix: '/svc', target }] })
    await gateway.start(9658)
    const sockets = new Set(upstreamSockets)
    await rawRequest(9658, '/svc/a')
    const [socket] = [...upstreamSockets].filter((socket) => !sockets.has(socket))
    expect(socket.destroyed).to.equal(false)

    await gateway.close()
    await sleep(100)

    expect(socket.destroyed).to.equal(true)
  })
})
