import { DurableObject } from 'cloudflare:workers'

const encoder = new TextEncoder()
function authorized(request, secret) {
  if (!secret || secret.length < 32) return false
  const header = encoder.encode(request.headers.get('authorization') ?? '')
  const expected = encoder.encode('Bearer ' + secret)
  return header.length === expected.length && crypto.subtle.timingSafeEqual(header, expected)
}

function reply(status, ticket) {
  return new Response(ticket ? JSON.stringify({ ticket }) : null, {
    status, headers: { 'cache-control': 'no-store', 'content-type': 'application/json' },
  })
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    if (request.method !== 'POST' || !['/v1/jobs', '/v1/pull', '/v1/ack'].includes(path)) return reply(404)
    if (!authorized(request, path === '/v1/jobs' ? env.PUSH_SECRET : env.PULL_SECRET)) return reply(403)
    const length = Number(request.headers.get('content-length'))
    if (!length || length > 256 || request.headers.has('content-encoding')) return reply(413)
    const data = await request.json().catch(() => null)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return reply(400)
    const inbox = env.INBOX.getByName('atelier-setup-migrations')
    if (path === '/v1/pull') {
      if (Object.keys(data).length) return reply(400)
      const ticket = await inbox.pull()
      return reply(ticket ? 200 : 204, ticket)
    }
    if (Object.keys(data).length !== 1 || typeof data.ticket !== 'string' || !/^[\w-]{144}$/.test(data.ticket)) return reply(400)
    if (path === '/v1/ack') {
      await inbox.ack(data.ticket)
      return reply(204)
    }
    return reply(await inbox.admit(data.ticket))
  },
}

// One bounded FIFO per reader. No filenames, origins, keys or cleartext job IDs.
export class ReaderInbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec('CREATE TABLE IF NOT EXISTS tickets (ticket TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
    this.sql.exec('CREATE TABLE IF NOT EXISTS reader (id INTEGER PRIMARY KEY, seen INTEGER NOT NULL)')
  }
  async admit(ticket) {
    // Let the owner retry rather than queueing work on a sleeping Mac.
    const seen = this.sql.exec('SELECT seen FROM reader WHERE id = 1').toArray()[0]?.seen
    if (!seen || Date.now() - seen > 240000) return 503
    const expires = Date.now() + 3600000
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(expires)
    if (this.sql.exec('SELECT COUNT(*) AS n FROM tickets').one().n >= 40) return 503
    this.sql.exec('INSERT OR IGNORE INTO tickets VALUES(?, ?)', ticket, expires)
    return 202
  }
  pull() {
    this.sql.exec('INSERT OR REPLACE INTO reader VALUES(1, ?)', Date.now())
    return this.sql.exec('SELECT ticket FROM tickets WHERE expires > ? ORDER BY rowid LIMIT 1', Date.now()).toArray()[0]?.ticket ?? null
  }
  ack(ticket) {
    this.sql.exec('DELETE FROM tickets WHERE ticket = ?', ticket)
  }
  async alarm() {
    this.sql.exec('DELETE FROM tickets WHERE expires <= ?', Date.now())
    const next = this.sql.exec('SELECT MIN(expires) AS deadline FROM tickets').one().deadline
    if (next !== null) await this.ctx.storage.setAlarm(next)
  }
}
