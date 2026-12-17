'use strict';

const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { EventEmitter } = require('node:events');
const { registerFipConnection } = require('../../../lib/fip-connection');

// Use the real registered handlers with in-process requests. No HTTP listener.
function routes(publicBaseUrl, now) {
  const handlers = new Map();
  const app = {
    locals: {},
    get(name, handler) { handlers.set('GET ' + name, handler); },
    post(name, handler) { handlers.set('POST ' + name, handler); }
  };
  registerFipConnection(app, { publicBaseUrl, now });
  async function dispatch(method, path, headers, body) {
    const handler = handlers.get(method + ' ' + path);
    if (!handler) return { status: 404 };
    const req = { body, get: name => headers[name], is: type => headers['content-type'] === type };
    const result = { status: 200, headers: {} };
    const res = Object.assign(new EventEmitter(), {
      setHeader(name, value) { result.headers[name] = value; },
      status(code) { result.status = code; return this; },
      type(type) { result.contentType = type; return this; },
      sendFile(name, { root }) {
        result.contentType = name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
        this.send(readFileSync(join(root, name)));
      },
      send(bytes) { result.body = bytes; this.end(); },
      end() { this.headersSent = true; this.emit('close'); }
    });
    await handler(req, res);
    return result;
  }
  return { locals: app.locals, dispatch };
}

module.exports = { routes };
