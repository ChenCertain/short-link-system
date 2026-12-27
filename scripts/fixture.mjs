import { randomBytes, webcrypto } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'

export async function setup(t, serveAssets, { deferMigrations = [] } = {}) {
  // Node 18 的 Web Crypto 默认不一定挂在 globalThis 上。
  globalThis.crypto ??= webcrypto
  const secret = randomBytes(32).toString('hex')
  const bundle = await build({
    // 测试时等待后台写入结束，避免断言与 waitUntil 竞争。
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import app from './worker/src/index.ts'
        export default {
          scheduled: app.scheduled,
          async fetch(request, env) {
            const tasks = []
            const response = await app.fetch(request, env, { waitUntil: task => tasks.push(task) })
            await Promise.all(tasks)
            return response
          }
        }
      `,
    },
    write: false,
    bundle: true,
    external: ['cloudflare:*'],
    format: 'esm',
  })
  const assets = []
  const mf = new Miniflare({
    compatibilityDate: '2024-09-23',
    modules: true,
    script: bundle.outputFiles[0].text,
    d1Databases: ['DB'],
    kvNamespaces: ['KV'],
    bindings: { JWT_SECRET: secret },
    serviceBindings: {
      ASSETS(request) {
        const path = new URL(request.url).pathname
        if (serveAssets) return serveAssets(path)
        assets.push(path)
        if (path !== '/') return new Response(null, { status: 404 })
        if (request.headers.get('If-None-Match') === '"v1"') return new Response(null, { status: 304 })
        return new Response('首页', { headers: { ETag: '"v1"', 'Content-Type': 'text/html' } })
      },
    },
  })
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('DB')
  const kv = await mf.getKVNamespace('KV')
  const deferred = new Map()
  // 仓库现有迁移均为独立 SQL 语句。
  for (const file of (await readdir('migrations')).filter(f => f.endsWith('.sql')).sort()) {
    const sql = await readFile('migrations/' + file, 'utf8')
    const statements = sql.replace(/--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)
    const version = file.slice(0, 4)
    if (deferMigrations.includes(version)) deferred.set(version, statements)
    else await db.batch(statements.map(s => db.prepare(s)))
  }
  await db.batch([
    db.prepare("INSERT INTO users(email, name, role, password_hash) VALUES ('a@test.invalid', 'A', 'super_admin', ''), ('b@test.invalid', 'B', 'user', '')"),
    db.prepare("INSERT INTO domains(domain, status, added_by, is_default_short_link) VALUES ('s.test','active',1,1), ('x.test','active',1,0)"),
    db.prepare("INSERT INTO short_links(short_code, target_url, created_by, domain_id, redirect_type) VALUES ('abc', 'https://example.org/a', 1, 1, 301), ('abc', 'https://example.org/b', 2, 2, 302)"),
    db.prepare("INSERT INTO short_links(short_code, target_url, created_by, domain_id, password) VALUES ('locked','https://example.org/private',1,1,'test')"),
    db.prepare("UPDATE system_config SET value = '301' WHERE key = 'default_redirect_type'"),
  ])
  const utils = await build({ entryPoints: ['worker/src/utils.ts'], bundle: true, write: false, format: 'esm' })
  const utilsModule = await import('data:text/javascript;base64,' + Buffer.from(utils.outputFiles[0].contents).toString('base64'))
  async function tokenFor(user_id) {
    return utilsModule.signJWT({ user_id, role: user_id === 1 ? 'super_admin' : 'user' }, secret)
  }
  return { db, kv, assets, mf, tokenFor, deferred, utils: utilsModule }
}
