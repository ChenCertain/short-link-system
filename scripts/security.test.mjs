import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { setup } from './fixture.mjs'

function client(mf) {
  return async (path, token, method = 'GET', data) => {
    const headers = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    const response = await mf.dispatchFetch('https://s.test/api/' + path, {
      method, headers, body: data && JSON.stringify(data),
    })
    assert.equal(response.headers.get('Cache-Control'), 'no-store', path)
    const text = await response.text()
    return { status: response.status, data: text ? JSON.parse(text) : null }
  }
}

test('后台安全迁移未完成时暂停服务，补齐后无需重启', async t => {
  const { db, mf, tokenFor, deferred } = await setup(t, undefined, { deferMigrations: ['0011', '0012'] })
  const api = client(mf)
  const session = await tokenFor(1)
  const pending = async path => {
    const { status, data } = await api(path, session)
    assert.equal(status, 503)
    assert.equal(data.code, 'SECURITY_SCHEMA_REQUIRED')
    assert.doesNotMatch(data.error, /SQL|users|verification_codes|rate_limits/i)
  }
  await pending('health')
  await pending('auth/init-status')
  await pending('auth/me')
  await pending('links')
  assert.equal((await api('auth/send-code', null, 'POST', {})).status, 503)
  assert.equal((await api('config/public')).status, 200)
  const jump = await mf.dispatchFetch('https://s.test/abc', { redirect: 'manual', method: 'HEAD' })
  assert.equal(jump.status, 301)
  assert.equal(jump.headers.get('cache-control'), 'no-store')
  await db.batch(deferred.get('0011').map(sql => db.prepare(sql)))
  const migration = deferred.get('0012')
  // 依次验证缺少令牌版本、验证码账号和错误次数的中间状态。
  for (const sql of migration.slice(0, 3)) {
    await pending('auth/me')
    await db.prepare(sql).run()
  }
  await db.batch(migration.slice(3).map(sql => db.prepare(sql)))
  for (const path of ['health', 'auth/init-status', 'auth/me', 'links']) {
    assert.equal((await api(path, session)).status, 200, path)
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM verification_codes').first()).n, 0)
})

test('API 成功、失败、预检和尾斜杠路径都禁止缓存，静态资源仍可缓存', async t => {
  const { mf, tokenFor } = await setup(t, async path =>
    new Response('ok', { headers: { 'Content-Type': path === '/' ? 'text/html' : 'text/javascript' } }))
  const api = client(mf)
  const session = await tokenFor(2)
  assert.equal((await api('auth/me')).status, 401)
  assert.equal((await api('auth/me/', session)).status, 200)
  assert.equal((await api('links', session)).status, 200)
  assert.equal((await api('profile', session)).status, 200)
  assert.equal((await api('config', session)).status, 403)
  assert.equal((await api('missing')).status, 404)
  assert.equal((await api('links', null, 'OPTIONS')).status, 204)
  const page = await mf.dispatchFetch('https://s.test/login')
  assert.match(page.headers.get('cache-control'), /must-revalidate/)
  const asset = await mf.dispatchFetch('https://s.test/assets/index-AC42ed8x.js')
  assert.match(asset.headers.get('cache-control'), /immutable/)
})

test('正常登录、本人改密和管理员重置都维持正确的会话版本', async t => {
  const { db, mf, tokenFor } = await setup(t)
  const api = client(mf)
  const email = 'b@test.invalid'
  const password = 'Local-only-7-Example'
  async function issue(purpose, code, userId) {
    await db.prepare('INSERT INTO verification_codes(email, purpose, code, user_id, expires_at) VALUES (?, ?, ?, ?, unixepoch()+600)')
      .bind(email, purpose, code, userId).run()
  }
  await issue('set_password', '510240', 2)
  const initial = await api('auth/setup-password', null, 'POST', { email, password, verify_code: '510240' })
  assert.equal(initial.status, 200)
  await issue('login', '730104', 2)
  const login = await api('auth/verify-login', null, 'POST', { email, password, verify_code: '730104' })
  assert.equal(login.status, 200)
  const old = login.data.token
  assert.equal((await api('auth/me', old)).status, 200)
  const changed = await api('profile/password', old, 'PUT', { old_password: password, new_password: 'Local-Changed-7-Example' })
  assert.equal(changed.status, 200)
  const current = changed.data.token
  assert.ok(current)
  for (const path of ['auth/me', 'links']) {
    assert.equal((await api(path, old)).status, 401)
    assert.equal((await api(path, current)).status, 200)
  }
  const reset = await api('users/2', await tokenFor(1), 'PUT', { password: 'Local-reset-8-Example' })
  assert.equal(reset.status, 200)
  assert.equal((await api('links', current)).status, 401)
  assert.equal((await db.prepare('SELECT token_version FROM users WHERE id=2').first()).token_version, 2)
})

test('邮箱验证码按账号绑定，达到错误次数上限后作废', async t => {
  const { db, utils } = await setup(t)
  const params = { email: 'b@test.invalid', purpose: 'change_email', userId: 2 }
  await utils.insertVerificationCode(db, {
    ...params, code: '230152', expiresAt: Math.floor(Date.now() / 1000) + 600,
  })
  assert.equal(await utils.findVerificationCode(db, { ...params, userId: 1 }), null)
  assert.equal(await utils.findVerificationCode(db, { ...params, userId: null }), null)
  const record = await utils.findVerificationCode(db, params)
  assert.equal(record.attempts, 0)
  await db.prepare('UPDATE verification_codes SET attempts = 4 WHERE id = ?').bind(record.id).run()
  await utils.recordVerificationFailure(db, record.id)
  assert.equal(await utils.findVerificationCode(db, params), null)
  assert.equal(await utils.consumeVerificationCode(db, record.id), false)
})

test('Git 忽略各环境配置并保留示例模板', () => {
  const files = ['.env', '.env.production', '.env.staging', 'frontend/.env.development',
    'worker/.env.local', 'worker/.dev.vars', 'worker/.dev.vars.production', 'worker/wrangler.build.toml']
  const paths = [...files, '.env.example', 'frontend/.env.example']
  const ignored = execFileSync('git', ['check-ignore', '--no-index', '--', ...paths], { encoding: 'utf8' })
  assert.deepEqual(ignored.trim().split(/\r?\n/), files)
})
