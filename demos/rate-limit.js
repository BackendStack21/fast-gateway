'use strict'

const gateway = require('../index')
const rateLimit = require('express-rate-limit')

gateway({
  middlewares: [
    // acquire request IP
    (req, res, next) => {
      // behind a proxy you control, use the address it sets instead. Headers such
      // as x-forwarded-for can't be trusted otherwise, any client can send them
      req.ip = req.socket.remoteAddress
      return next()
    },
    // rate limiter
    rateLimit({
      windowMs: 1 * 60 * 1000, // 1 minutes
      max: 60, // limit each IP to 60 requests per windowMs
      // restana has no "trust proxy" setting, the request IP is acquired above
      validate: { trustProxy: false, xForwardedForHeader: false },
      handler: (req, res) => {
        res.send('Too many requests, please try again later.', 429)
      }
    })
  ],
  routes: [{
    prefix: '/public',
    target: 'http://localhost:3000'
  }]
}).start(8080).then(() => console.log('API Gateway listening on 8080 port!'))

const service = require('restana')({})
service
  .get('/hi', (req, res) => res.send('Hello World!'))
  .start(3000).then(() => console.log('Public service listening on 3000 port!'))
