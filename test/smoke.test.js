'use strict'

const { describe, it } = require('node:test')
const expect = require('chai').expect
const request = require('supertest')
const fastGateway = require('../index')
const config = require('./config')
const { onErrorCalls } = config

let remote, gateway

describe('API Gateway', () => {
  it('initialize', async () => {
    // init gateway
    gateway = await fastGateway(await config()).start(8080)

    // init remote service
    remote = require('restana')({})
    remote.get('/endpoint-proxy', (req, res) =>
      res.send({
        name: 'endpoint-proxy'
      })
    )
    remote.get('/info', (req, res) =>
      res.send({
        name: 'fast-gateway'
      })
    )
    remote.get('/chunked', (req, res) => {
      res.write('user')
      res.write('1')
      res.end()
    })
    remote.get('/large-chunked', (req, res) => {
      // Sends a 2MB chunked response to test buffer overflow protection
      const buf = Buffer.alloc(2 * 1024 * 1024, 'x')
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.write(buf)
      res.end()
    })
    remote.get('/cache', (req, res) => {
      res.setHeader('x-cache-timeout', '1 second')
      res.send({
        time: new Date().getTime()
      })
    })
    remote.get('/cache-expire', (req, res) => {
      res.setHeader('x-cache-expire', 'GET/users/cache')
      res.send({})
    })
    remote.get('/cache-expire-pattern', (req, res) => {
      res.setHeader('x-cache-expire', 'GET/users/*')
      res.send({})
    })
    remote.get('/longop', (req, res) => {
      setTimeout(() => {
        res.send({})
      }, 2000)
    })
    remote.post('/204', (req, res) => res.send(204))
    remote.get('/endpoint-proxy-methods', (req, res) =>
      res.send({
        name: 'endpoint-proxy-methods'
      })
    )
    remote.put('/endpoint-proxy-methods-put', (req, res) =>
      res.send({
        name: 'endpoint-proxy-methods-put'
      })
    )
    remote.post('/endpoint-proxy-methods', (req, res) =>
      res.send({
        name: 'endpoint-proxy-methods'
      })
    )
    remote.get(['/qs-no-overwrite', '/qs'], (req, res) => {
      res.send(req.query)
    })

    await remote.start(3000)
  })

  it('services.json contains registered services', async () => {
    await request(gateway)
      .get('/services.json')
      .expect(200)
      .then((response) => {
        expect(
          response.body.find((service) => service.prefix === '/users')
        ).to.deep.equal({
          prefix: '/users',
          docs: {
            name: 'Users Service',
            endpoint: 'swagger.json',
            type: 'swagger'
          }
        })
      })
  })

  it('remote is proxied /users/response-time/204 - 204', async () => {
    await request(gateway).post('/users/response-time/204').expect(204)
  })

  it('(cors present) OPTIONS /users/response-time/info - 204', async () => {
    await request(gateway)
      .options('/users/response-time/info')
      .expect(204)
      .then((response) => {
        expect(response.header['access-control-allow-origin']).to.equal('*')
      })
  })

  it('(cors present) OPTIONS /users/info - 204', async () => {
    await request(gateway)
      .options('/users/info')
      .expect(204)
      .then((response) => {
        expect(response.header['access-control-allow-origin']).to.equal('*')
      })
  })

  it('(response-time not present) OPTIONS /users/info - 204', async () => {
    await request(gateway)
      .options('/users/info')
      .expect(204)
      .then((response) => {
        expect(response.header['x-response-time']).to.equal(undefined)
      })
  })

  it('(response-time present) GET /users/response-time/info - 200', async () => {
    await request(gateway)
      .get('/users/response-time/info')
      .expect(200)
      .then((response) => {
        expect(typeof response.header['x-response-time']).to.equal('string')
      })
  })

  it('(cache created 1) GET /users/cache - 200', async () => {
    await request(gateway)
      .get('/users/cache')
      .expect(200)
      .then((response) => {
        expect(response.headers['x-cache-hit']).to.equal(undefined)
        expect(typeof response.body.time).to.equal('number')
      })
  })

  it('(cache hit) GET /users/cache - 200', async () => {
    await request(gateway)
      .get('/users/cache')
      .expect(200)
      .then((response) => {
        expect(response.headers['x-cache-hit']).to.equal('1')
        expect(typeof response.body.time).to.equal('number')
      })
  })

  it('(cache expire) GET /users/cache-expire - 200', async () => {
    await request(gateway).get('/users/cache-expire').expect(200)
  })

  it('(cache created 2) GET /users/cache - 200', async () => {
    return request(gateway)
      .get('/users/cache')
      .expect(200)
      .then((response) => {
        expect(response.headers['x-cache-hit']).to.equal(undefined)
      })
  })

  it('(cache expire pattern) GET /users/cache-expire-pattern - 200', async () => {
    await request(gateway).get('/users/cache-expire-pattern').expect(200)
  })

  it('(cache created 3) GET /users/cache - 200', async () => {
    return request(gateway)
      .get('/users/cache')
      .expect(200)
      .then((response) => {
        expect(response.headers['x-cache-hit']).to.equal(undefined)
      })
  })

  it('Should timeout on GET /longop - 504', async () => {
    return request(gateway).get('/users/longop').expect(504)
  })

  it('GET /users/info - 200', async () => {
    await request(gateway)
      .get('/users/info')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('fast-gateway')
      })
  })

  it('GET /users-regex/info - 200', async () => {
    await request(gateway)
      .get('/users-regex/info')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('fast-gateway')
      })
  })

  it('GET /endpoint-proxy - 200', async () => {
    await request(gateway)
      .get('/endpoint-proxy')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('endpoint-proxy')
      })
  })

  it('GET /endpoint-proxy-methods - 200', async () => {
    await request(gateway)
      .get('/endpoint-proxy-methods')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('endpoint-proxy-methods')
      })
  })

  it('POST /endpoint-proxy-methods - 200', async () => {
    await request(gateway)
      .post('/endpoint-proxy-methods')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('endpoint-proxy-methods')
      })
  })

  it('PUT /endpoint-proxy-methods - 404', async () => {
    await request(gateway).put('/endpoint-proxy-methods').expect(404)
  })

  it('PUT /endpoint-proxy-methods-put - 200', async () => {
    await request(gateway)
      .put('/endpoint-proxy-methods-put')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('endpoint-proxy-methods-put')
      })
  })

  it('GET /endpoint-proxy-sdfsfsfsf - should fail with 404 because pathRegex=""', async () => {
    await request(gateway).get('/endpoint-proxy-sdfsfsfsf').expect(404)
  })

  it('(aggregation cache created) GET /users/proxy-aborted/info - 200', async () => {
    await request(gateway)
      .get('/users/proxy-aborted/info')
      .expect(200)
      .then((response) => {
        expect(response.text).to.equal('Hello World!')
      })
  })

  it('(aggregation) GET /regex/match - 200', async () => {
    await request(gateway)
      .get('/regex/match')
      .expect(200)
      .then((response) => {
        expect(response.text).to.equal('Matched via Regular Expression!')
      })
  })

  it('(aggregation) GET /regex/match/match/match - 200', async () => {
    await request(gateway)
      .get('/regex/match/match/match')
      .expect(200)
      .then((response) => {
        expect(response.text).to.equal('Matched via Regular Expression!')
      })
  })

  it('(aggregation cache created after expire) GET /users/proxy-aborted/info - 200', (t, done) => {
    setTimeout(() => {
      request(gateway)
        .get('/users/proxy-aborted/info')
        .expect(200)
        .then((response) => {
          expect(response.text).to.equal('Hello World!')
          expect(response.headers['x-cache-hit']).to.equal(undefined)
          done()
        })
    }, 1100)
  })

  it('POST /users/info - 404', async () => {
    await request(gateway).post('/users/info').expect(404)
  })

  it('(hooks) GET /users/response-time/info - 200', async () => {
    await request(gateway)
      .get('/users/response-time/info')
      .expect(200)
      .then((response) => {
        expect(response.header['post-processed']).to.equal('true')
      })
  })

  it('(hooks) GET /users/on-request-error/info - 500', async () => {
    await request(gateway)
      .get('/users/on-request-error/info')
      .expect(500)
  })

  it('(hooks) onError — sync hook called with err, req, res', async () => {
    onErrorCalls.length = 0

    await request(gateway)
      .get('/users/on-error-sync/info')
      .expect(500)

    expect(onErrorCalls).to.have.lengthOf(1)
    expect(onErrorCalls[0].type).to.equal('sync')
    expect(onErrorCalls[0].err.message).to.equal('sync hook test')
    expect(onErrorCalls[0].url).to.equal('/info')
  })

  it('(hooks) onError — async hook called and awaited', async () => {
    onErrorCalls.length = 0

    await request(gateway)
      .get('/users/on-error-async/info')
      .expect(500)

    expect(onErrorCalls).to.have.lengthOf(1)
    expect(onErrorCalls[0].type).to.equal('async')
    expect(onErrorCalls[0].err.message).to.equal('async hook test')
  })

  it('(hooks) onError — throwing hook does not suppress original error', async () => {
    onErrorCalls.length = 0

    await request(gateway)
      .get('/users/on-error-throws/info')
      .expect(500)

    // onError was called despite throwing internally
    expect(onErrorCalls).to.have.lengthOf(1)
    expect(onErrorCalls[0].type).to.equal('throws')
    // error still propagated to client (500 returned)
  })

  it('(hooks) onError — not called when no error occurs', async () => {
    onErrorCalls.length = 0

    await request(gateway)
      .get('/users/info')
      .expect(200)

    expect(onErrorCalls).to.have.lengthOf(0)
  })

  it('(Connection: close) chunked transfer-encoding support', async () => {
    await request(gateway)
      .get('/users/chunked')
      .set({ Connection: 'close' })
      .expect(200)
      .then((response) => {
        expect(response.text).to.equal('user1')
      })
  })

  it('(Connection: keep-alive) chunked transfer-encoding support', async () => {
    await request(gateway)
      .get('/users/chunked')
      .set('Connection', 'keep-alive')
      .then((res) => {
        expect(res.text).to.equal('user1')
      })
  })

  it('large chunked streamed when Connection close (above buffer limit)', async () => {
    await request(gateway)
      .get('/users/large-chunked')
      .set({ Connection: 'close' })
      .buffer(true)
      .parse((res, cb) => {
        let length = 0
        res.on('data', (chunk) => { length += chunk.length })
        res.on('end', () => cb(null, length))
      })
      .expect(200)
      .then((response) => {
        expect(response.body).to.equal(2 * 1024 * 1024)
      })
  })

  it('large chunked streamed normally when Connection keep-alive', async () => {
    await request(gateway)
      .get('/users/large-chunked')
      .set('Connection', 'keep-alive')
      .expect(200)
  })

  it('(Should overwrite query string using req.query) GET /qs - 200', async () => {
    await request(gateway)
      .get('/qs?name=nodejs&category=js')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('fast-gateway')
        expect(response.body.category).to.equal('js')
      })
  })

  it('(Should NOT overwrite query string using req.query) GET /qs-no-overwrite - 200', async () => {
    await request(gateway)
      .get('/qs-no-overwrite?name=nodejs&category=js')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('nodejs')
        expect(response.body.category).to.equal('js')
      })
  })

  it('(Should overwrite query string using queryString option) GET /qs2 - 200', async () => {
    await request(gateway)
      .get('/qs2?name=fast-gateway')
      .expect(200)
      .then((response) => {
        expect(response.body.name).to.equal('qs-overwrite')
      })
  })

  it('GET /lambda/hi', async () => {
    await request(gateway)
      .get('/lambda/hi')
      .then((res) => {
        expect(res.text).to.equal('Go Serverless!')
      })
  })

  it('close', { timeout: 10 * 1000 }, async function () {
    await remote.close()
    await gateway.close()
  })
})
