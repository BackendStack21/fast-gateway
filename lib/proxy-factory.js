'use strict'

const { STATUS_CODES } = require('http')

// http-lambda-proxy processes the Lambda response in the invocation callback,
// an error thrown there (invalid status code or header values, unexpected
// payloads...) would be an uncaught exception.
// aws-sdk is a dependency of http-lambda-proxy, it is not always hoisted
const requireAwsSdk = () => {
  try {
    return require('aws-sdk')
  } catch (_) /* istanbul ignore next */ {
    return require(require.resolve('aws-sdk', {
      paths: [require.resolve('http-lambda-proxy')]
    }))
  }
}

// function errors can be as large as any other payload (6MB)
const MAX_WARNING_LENGTH = 1024
const FRAMING_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade']

// The response is framed by the HTTP server using the actual body: a wrong
// length would desynchronize the client (or CDN) connection.
const withoutFraming = (headers, req) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => {
    name = name.toLowerCase()

    return !FRAMING_HEADERS.includes(name) &&
      // HEAD responses describe a body that is not sent
      (name !== 'content-length' || req.method === 'HEAD')
  }))

// Lambda service errors contain ARNs, and function errors anything (hosts,
// credentials...). They are reported to the operator, never to the client.
const invocationError = (err, response) => {
  if (err) return { statusCode: isUnavailable(err) ? 503 : 502, details: err.message }

  // "Handled" errors have a 200 status code too
  return response.FunctionError
    ? { statusCode: 502, details: `${response.FunctionError}: ${response.Payload}` }
    : null
}

const isUnavailable = (err) =>
  err.statusCode === 429 || String(err.message).startsWith('Function not found:')

const guardedLambdaProxy = (httpLambdaProxy, config) => {
  let { lambdaProxy, target, logType, qualifier, clientContext, ...awsConfig } = config
  if (!lambdaProxy) {
    // same as the http-lambda-proxy default
    const AWS = requireAwsSdk()
    const lambda = new AWS.Lambda(awsConfig)
    lambdaProxy = (params, cb) => lambda.invoke(params, cb)
  }

  // the function is invoked synchronously by the proxy
  let current
  const proxy = httpLambdaProxy({
    ...config,
    lambdaProxy: (params, cb) => {
      const { res, headerNames } = current

      lambdaProxy(params, (err, response) => {
        try {
          const failure = invocationError(err, response)
          if (failure) {
            process.emitWarning(
              `Lambda invocation failed (${params.FunctionName}): ${failure.details}`.slice(0, MAX_WARNING_LENGTH)
            )
            res.statusCode = failure.statusCode
            res.end(STATUS_CODES[failure.statusCode])

            return
          }

          cb(err, response)
        } catch (_) {
          try {
            // headers of the lambda response don't describe the error
            res.getHeaderNames().forEach((name) => {
              if (!headerNames.includes(name)) res.removeHeader(name)
            })
            res.statusCode = 502
            res.end('Bad Gateway')
          } catch (_) {
            // the response was already partially sent
            res.destroy()
          }
        }
      })
    }
  })

  return (req, res, url, opts) => {
    current = { res, headerNames: res.getHeaderNames() }
    try {
      return proxy(req, res, url, {
        ...opts,
        rewriteHeaders: (headers) =>
          withoutFraming(opts.rewriteHeaders ? opts.rewriteHeaders(headers) : headers, req)
      })
    } finally {
      current = undefined
    }
  }
}

// returns { proxy, close }, "close" is optional
module.exports = (() => {
  let fastProxyLite, httpLambdaProxy, fastProxyLegacy

  return ({ proxyType, opts, route }) => {
    const base = opts.targetOverride || route.target
    const config = route.proxyConfig || {}

    switch (proxyType) {
      case 'http':
        fastProxyLite = fastProxyLite || require('fast-proxy-lite')
        return fastProxyLite({
          base,
          ...config
        })

      case 'lambda':
        httpLambdaProxy = httpLambdaProxy || require('http-lambda-proxy')
        return {
          proxy: guardedLambdaProxy(httpLambdaProxy, {
            target: base,
            region: 'eu-central-1',
            ...config
          })
        }

      case 'http-legacy':
        fastProxyLegacy = fastProxyLegacy || require('fast-proxy')
        return fastProxyLegacy({
          base,
          ...config
        })

      default:
        throw new Error(`Unsupported proxy type: ${proxyType}!`)
    }
  }
})()
