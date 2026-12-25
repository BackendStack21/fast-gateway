'use strict'

const micromatch = require('micromatch')
const hasDotSegment = require('./dot-segments')
const { canonicalPath } = require('./route-shadowing')
const { onOpenNoOp } = require('./default-hooks').websocket

const CONNECTING = 0
const OPEN = 1
const MAX_CLOSE_REASON_BYTES = 123
// maximum size of the messages queued while the onOpen hook is pending
const MAX_PENDING_BYTES = 1 * 1024 * 1024 // 1MB
// maximum data read from the client meanwhile, including incomplete messages
const MAX_RECEIVED_BYTES = 2 * MAX_PENDING_BYTES
// accounted for each queued message, empty ones are not free either
const MESSAGE_OVERHEAD_BYTES = 16
// time other 'upgrade' listeners get to handle a socket before it is ended
const UNHANDLED_UPGRADE_TIMEOUT = 1000
// longer paths are not matched, glob matching a huge value can block the event loop
const MAX_PATH_LENGTH = 1024
// default time the upstream gets to complete the opening handshake
const UPSTREAM_HANDSHAKE_TIMEOUT = 30 * 1000
// maximum delay supported by setTimeout
const MAX_TIMEOUT = 2 ** 31 - 1

// faye-websocket only accepts 1000 or 3000-4999 as close codes
const toCloseCode = (code, fallback) =>
  Number.isInteger(code) && (code === 1000 || (code >= 3000 && code <= 4999))
    ? code
    : fallback

const toCloseReason = (reason) => {
  if (typeof reason !== 'string') return ''

  const buffer = Buffer.from(reason)
  if (buffer.length <= MAX_CLOSE_REASON_BYTES) return reason

  // don't cut a multi-byte UTF-8 character in half
  let end = MAX_CLOSE_REASON_BYTES
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--

  return buffer.toString('utf8', 0, end)
}

const close = (ws, code, reason) => {
  if (ws.readyState === CONNECTING || ws.readyState === OPEN) {
    ws.close(code, toCloseReason(reason))
  }
}

// resolves once the opening handshake has either completed or failed
const handshake = (ws) =>
  new Promise((resolve) => {
    if (ws.readyState !== CONNECTING) return resolve()
    ws.once('open', resolve)
    ws.once('close', resolve)
  })

// Messages are not read from the source while the destination is backed up,
// they would be buffered in memory without limit otherwise.
const relayMessages = (from, to) => {
  let paused = false

  to.on('drain', () => {
    if (paused) {
      paused = false
      from.resume()
    }
  })
  // The driver resumes the source by itself when the socket of the source
  // drains (traffic in the other direction), it is paused again then.
  from.on('drain', () => {
    if (paused) from.pause()
  })
  from.on('message', (event) => {
    if (to.send(event.data) === false && to.readyState === OPEN) {
      paused = true
      from.pause()
    }
  })
}

// onAbnormalClose is called when the close code can't be relayed
const relayClose = (from, to, onAbnormalClose) => {
  from.on('close', (event) => {
    // a paused peer would not read the reply to the close frame
    to.resume()

    const code = toCloseCode(event.code)
    if (code === undefined) return onAbnormalClose()

    close(to, code, event.reason)
  })
}

const getOnOpen = (route) => (route.hooks && route.hooks.onOpen) || onOpenNoOp

// Nobody reads from an upgraded socket: with unread data, neither the FIN of the
// client nor any server timeout would ever close it.
const reject = (socket, data) => {
  socket.resume()
  socket.end(data, () => socket.destroy())
}

module.exports = (config) => {
  const WebSocket = require('faye-websocket')

  const { routes, server } = config

  const matchers = routes.map((route) => {
    // wildcards don't match names starting with a dot by default:
    // "!/private/*" would match "/private/.a"
    const isNegated = [].concat(route.prefix).some((pattern) => /^!(?!\()/.test(pattern))
    const isCanonicalMatch = micromatch.matcher(route.prefix, { dot: true })

    return {
      route,
      isMatch: isNegated ? isCanonicalMatch : micromatch.matcher(route.prefix),
      isCanonicalMatch,
      isNegated
    }
  })

  // whether the onOpen hook of another route would be skipped
  const bypassesHook = (index, canonical) => {
    const accepted = [onOpenNoOp, getOnOpen(matchers[index].route)]
    for (const { route, isMatch, isCanonicalMatch } of matchers) {
      if (isCanonicalMatch(canonical) && !accepted.includes(getOnOpen(route))) return true
      // routes having less precedence don't matter
      if (isMatch(canonical)) return false
    }

    return false
  }

  const onUnhandled = (socket) => {
    if (server.listenerCount('upgrade') === 1) return reject(socket)

    // other 'upgrade' listeners on this server may still handle the socket
    setTimeout(() => {
      if (socket.writable && socket.bytesWritten === 0) reject(socket)
    }, UNHANDLED_UPGRADE_TIMEOUT).unref()
  }

  const onUpgrade = async (req, socket, body) => {
    if (!WebSocket.isWebSocket(req)) return onUnhandled(socket)

    const url = new URL('http://fw' + req.url)
    const prefix = url.pathname

    const index = prefix.length <= MAX_PATH_LENGTH
      ? matchers.findIndex((matcher) => matcher.isMatch(prefix))
      : -1
    if (index === -1) return onUnhandled(socket)

    // same rule as for HTTP routes: encoded forms are not resolved by the URL
    // parser, the upstream could resolve them and escape the route prefix, or
    // reach a path protected by the onOpen hook of another route
    const canonical = canonicalPath(prefix)
    const isBypass = canonical !== prefix && (
      bypassesHook(index, canonical) ||
      // e.g. "!/private/*"
      (matchers[index].isNegated && !matchers[index].isMatch(canonical))
    )
    if (hasDotSegment(req.url) || isBypass) {
      return reject(socket, 'HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }

    const { route } = matchers[index]
    const onOpen = getOnOpen(route)

    const subProtocols = route.subProtocols || []

    const client = new WebSocket(req, socket, body, subProtocols, {
      maxLength: route.proxyConfig?.maxLength
    })

    // queue messages received while the onOpen hook is pending
    const pending = []
    let pendingBytes = 0
    const queue = (event) => {
      pendingBytes += Buffer.byteLength(event.data) + MESSAGE_OVERHEAD_BYTES
      if (pendingBytes > MAX_PENDING_BYTES) return overflow()
      pending.push(event.data)
    }
    const overflow = () => {
      client.removeListener('message', queue)
      pending.length = 0
      close(client, 4413, 'Too much data before the connection was ready')
    }
    client.on('message', queue)

    // incomplete messages are buffered too, up to maxLength
    let receivedBytes = 0
    const limitReceived = (chunk) => {
      receivedBytes += chunk.length
      if (receivedBytes > MAX_RECEIVED_BYTES) {
        overflow()
        socket.destroySoon()
      }
    }
    socket.on('data', limitReceived)

    try {
      await onOpen(client, url.searchParams, req)
      await handshake(client)
      if (client.readyState !== OPEN) return

      const target = route.target + url.pathname + url.search
      const remote = new WebSocket.Client(
        target,
        client.protocol ? [client.protocol] : [],
        route.proxyConfig
      )

      // Nothing is read from the client until the upstream is ready, messages
      // already received stay in the (bounded) queue.
      client.pause()
      const timeout = route.timeout ?? UPSTREAM_HANDSHAKE_TIMEOUT
      const timer = timeout > 0 && timeout !== Infinity
        ? setTimeout(() => {
          client.resume()
          close(client, 4504, 'Upstream handshake timeout')
          close(remote, 1000)
        }, Math.min(timeout, MAX_TIMEOUT)).unref()
        : undefined

      remote.once('open', () => {
        clearTimeout(timer)
        client.removeListener('message', queue)
        socket.removeListener('data', limitReceived)
        pending.forEach((data) => remote.send(data))
        pending.length = 0

        relayMessages(client, remote)
        relayMessages(remote, client)
        client.resume()
      })
      remote.once('close', () => clearTimeout(timer))

      relayClose(client, remote, () => close(remote, 1000))
      // drop the client connection, so it sees an abnormal close (1006)
      relayClose(remote, client, () => socket.destroy())
    } catch (err) {
      await handshake(client)
      close(
        client,
        toCloseCode(err && err.closeEventCode, 4500),
        err && err.message
      )
    }
  }

  server.on('upgrade', (req, socket, body) => {
    // Node.js removes its own error listener from upgraded sockets: a client
    // resetting the connection would be an uncaught exception otherwise
    socket.on('error', () => socket.destroy())

    onUpgrade(req, socket, body).catch(() => socket.destroy())
  })
}
