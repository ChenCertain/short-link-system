import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setup } from './fixture.mjs'

test('短链 Worker', async (t) => {
  const { mf, db, kv, assets, tokenFor } = await setup(t)
  const tokens = {}
  const request = (path, init = {}) => mf.dispatchFetch('https://s.test' + path, { redirect: 'manual', ...init })

  await t.test('管理路由单次取入口，支持条件请求和 CSP，缺失资源保留 404', async () => {
    for (const url of ['/login', '/init', '/dashboard/links/']) {
      const page = await request(url, { headers: { Accept: 'text/html' } })
      assert.equal(page.status, 200)
      assert.match(page.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/)
      assert.deepEqual(assets.splice(0), ['/'])
    }
    assert.equal((await request('/dashboard', { headers: { 'If-None-Match': '"v1"' } })).status, 304)
    assert.equal((await request('/missing.js', { headers: { Accept: 'text/html' } })).status, 404)
  })

  await t.test('站点配置和初始化状态', async () => {
    const config = await (await request('/api/config/public')).json()
    const init = await (await request('/api/auth/init-status')).json()
    assert.equal(config.default_redirect_type, '301')
    assert.equal(config.site_name, init.site_name)
    assert.equal(init.initialized, false)
  })

  await t.test('列表计数、搜索和创建选项按用户隔离', async () => {
    for (const user_id of [1, 2]) {
      const token = await tokenFor(user_id)
      tokens[user_id] = token
      const get = async (query) => {
        const response = await request('/api/links' + query, { headers: { Authorization: 'Bearer ' + token } })
        assert.equal(response.status, 200)
        return response.json()
      }
      const filters = await get('/filter-options')
      assert.equal(filters.default_redirect_type, '301')
      assert.equal(filters.domains.length, user_id === 1 ? 2 : 0)
      assert.equal(filters.creators.length, user_id === 1 ? 2 : 1)
      if (user_id === 1) assert.equal(filters.domains[0].is_default_short_link, 1)
      const list = await get('?pageSize=1')
      assert.equal(list.total, user_id === 1 ? 3 : 1)
      assert.equal(list.links.length, 1)
      assert.equal((await get('?search=s.test')).total, user_id === 1 ? 2 : 0)
      if (user_id === 2) {
        await db.batch([
          db.prepare("INSERT INTO project_groups(name, created_by) VALUES ('team', 1)"),
          db.prepare("INSERT INTO user_group_relations(group_id, user_id) VALUES (1, 2)"),
          db.prepare("INSERT INTO group_domain_relations(group_id, domain_id) VALUES (1, 2)"),
        ])
        const member = await get('/filter-options')
        assert.deepEqual(member.domains.map(d => d.domain), ['x.test'])
        assert.equal(member.groups[0].name, 'team')
        assert.equal(member.domains[0].is_default_short_link, 0)
      }
    }
  })

  await t.test('同名短码按域名跳转，HEAD 不计数，密码页不返回目标', async () => {
    const head = await request('/abc/', { method: 'HEAD' })
    assert.equal(head.status, 301)
    assert.equal((await db.prepare('SELECT count(*) AS n FROM access_logs').first()).n, 0)
    const first = await request('/abc/')
    assert.equal(first.status, 301)
    assert.equal(first.headers.get('Location'), 'https://example.org/a')
    assert.equal(first.headers.get('Cache-Control'), 'no-store')
    assert.equal((await db.prepare('SELECT count(*) AS n FROM access_logs').first()).n, 1)
    const second = await mf.dispatchFetch('https://x.test/abc', { redirect: 'manual' })
    assert.equal(second.status, 302)
    assert.equal(second.headers.get('Location'), 'https://example.org/b')
    const locked = await request('/locked')
    assert.equal(locked.status, 401)
    assert.doesNotMatch(await locked.text(), /example.org/)
    await db.prepare("UPDATE short_links SET status = 'disabled' WHERE id = 1").run()
    assert.equal((await request('/abc')).status, 403)
  })

  await t.test('旧缓存不能把已续期的短链写成过期', async () => {
    const row = await db.prepare("SELECT * FROM short_links WHERE short_code = 'locked'").first()
    await kv.put('link:locked:s.test', JSON.stringify({ ...row, expires_at: 1 }))
    assert.equal((await request('/locked')).status, 401)
    assert.equal((await db.prepare('SELECT status FROM short_links WHERE id = ?').bind(row.id).first()).status, 'active')
    await db.prepare("INSERT INTO short_links(short_code, target_url, created_by, domain_id, expires_at) VALUES ('old', 'https://example.org', 1, 1, 1)").run()
    assert.equal((await request('/old')).status, 410)
  })
  const userRequest = async (user, path, method = 'GET', body) => {
    const response = await request('/api/' + path, {
      method,
      headers: { Authorization: 'Bearer ' + tokens[user], 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    const data = await response.json()
    assert.notEqual(response.status, 500, JSON.stringify(data))
    return { status: response.status, ...data }
  }
  const batch = (user, action, ids, extras) => userRequest(user, 'links/batch', 'POST', { action, ids, ...extras })

  await t.test('个人收藏、置顶、最近使用、标签和文字筛选互不串号', async () => {
    const created = await userRequest(1, 'links/tags', 'POST', { name: '直播', color: 'blue' })
    const tagId = created.tag.id
    assert.equal((await userRequest(2, 'links/tags/' + tagId, 'DELETE')).status, 404)
    assert.equal((await batch(2, 'tag', [2], { tagId, value: true })).status, 404)
    for (const action of ['favorite', 'pin', 'recent', 'tag']) {
      assert.equal((await batch(1, action, [2], { value: true, tagId })).status, 200)
    }
    assert.equal((await userRequest(1, 'links')).links[0].id, 2)
    for (const query of ['view=favorites', 'view=recent', 'tag=' + tagId, 'search=直播']) {
      const mine = await userRequest(1, 'links?' + query)
      assert.equal(mine.total, 1)
      assert.deepEqual(mine.links[0].tag_ids, [tagId])
      assert.equal((await userRequest(2, 'links?' + query)).total, 0)
    }
    assert.equal((await userRequest(1, 'links?search=%25')).total, 0)
    assert.equal((await userRequest(1, 'links/tags/' + tagId, 'PUT', { name: '素材', color: 'green' })).tag.name, '素材')
    assert.equal((await batch(1, 'tag', [2], { tagId, value: false })).status, 200)
    assert.equal((await userRequest(1, 'links?tag=' + tagId)).total, 0)
    assert.equal((await userRequest(1, 'links/tags/' + tagId, 'DELETE')).status, 200)
  })

  await t.test('批量权限、有效期、状态和部分无效请求', async () => {
    assert.equal((await batch(2, 'trash', [1, 2])).status, 403)
    assert.equal((await batch(1, 'disable', [2, 9000])).status, 404)
    assert.equal((await batch(1, 'expiry', [2], { expires_at: 1 })).status, 400)
    assert.equal((await userRequest(2, 'links')).links[0].status, 'active')
    const expires = Math.floor(Date.now() / 1000) + 86400
    assert.equal((await batch(1, 'expiry', [2, 3], { expires_at: expires })).count, 2)
    assert.equal((await userRequest(2, 'links')).links[0].expires_at, expires)
    assert.equal((await batch(1, 'disable', [2, 3])).count, 2)
    assert.equal((await request('/locked')).status, 403)
    assert.equal((await batch(1, 'enable', [2, 3])).count, 2)
    assert.equal((await batch(1, 'expiry', [2, 3], { expires_at: null })).count, 2)
    assert.equal((await request('/locked')).status, 401)
  })

  await t.test('回收站隔离、恢复、彻底删除和到期任务', async () => {
    assert.equal((await userRequest(1, 'links/1', 'DELETE')).status, 200)
    assert.equal((await request('/abc')).status, 404)
    assert.equal((await userRequest(1, 'links/1')).status, 404)
    assert.equal((await userRequest(1, 'stats/link/1')).status, 404)
    assert.equal((await userRequest(2, 'links?view=trash')).total, 0)
    assert.equal((await userRequest(1, 'links?view=trash')).total, 1)
    assert.equal((await batch(2, 'restore', [1])).status, 403)
    assert.equal((await batch(1, 'restore', [1])).status, 200)
    assert.equal((await request('/abc')).status, 403)
    assert.equal((await db.prepare('SELECT count(*) AS n FROM access_logs WHERE short_link_id = 1').first()).n, 1)
    assert.equal((await batch(1, 'purge', [1])).status, 404)
    assert.equal((await batch(1, 'trash', [1, 2, 3])).count, 3)
    // 账号 1 还有一条已过期但未删除的 /old，账号 2 的短链只在回收站。
    assert.deepEqual((await userRequest(1, 'links/filter-options')).creators.map(u => u.id), [1])
    assert.equal((await userRequest(2, 'links/filter-options')).creators.length, 0)
    assert.equal((await userRequest(1, 'links/filter-options?view=trash')).creators.length, 2)
    assert.equal((await userRequest(2, 'links/filter-options?view=trash')).creators.length, 1)
    assert.equal((await batch(1, 'purge', [1])).status, 200)
    assert.equal((await db.prepare('SELECT count(*) AS n FROM access_logs WHERE short_link_id = 1').first()).n, 0)
    await db.prepare('UPDATE short_links SET deleted_at = unixepoch() - 2592001 WHERE id = 2').run()
    assert.equal((await batch(1, 'restore', [2])).status, 404)
    await (await mf.getWorker()).scheduled()
    assert.equal(await db.prepare('SELECT id FROM short_links WHERE id = 2').first(), null)
    assert.equal((await userRequest(1, 'links?view=trash')).total, 1)
    assert.equal((await batch(1, 'restore', [3])).status, 200)
    assert.equal((await request('/locked')).status, 401)
    const stats = await userRequest(1, 'stats/overview')
    assert.equal(stats.total_links, 2)
    assert.equal(stats.expired_links, 1)
    assert.equal((await userRequest(1, 'stats/geo')).total, 0)
    assert.equal((await userRequest(1, 'stats/top-links')).links.length, 0)
  })
  await t.test('项目组权限按用户实时校验，回收站隐藏记录，审核状态不被恢复操作覆盖', async () => {
    await db.prepare("INSERT INTO short_links(short_code,target_url,created_by,domain_id,group_id,review_status) VALUES ('pending','https://example.org',1,1,1,'pending')").run()
    const item = (await userRequest(1, 'links?review=pending&groupId=1')).links[0]
    assert.ok(item.id)
    assert.equal((await batch(2, 'trash', [item.id])).status, 403)
    assert.equal((await batch(1, 'trash', [item.id])).status, 200)
    assert.equal((await userRequest(1, 'links/pending-reviews')).links.length, 0)
    assert.equal((await userRequest(1, 'groups/1')).links.length, 0)
    assert.equal((await batch(1, 'restore', [item.id])).status, 200)
    assert.equal((await request('/pending')).status, 403)
    assert.equal((await batch(1, 'enable', [item.id])).status, 200)
    assert.equal((await request('/pending')).status, 403)
  })

  await t.test('一万条数据下的置顶、分页、筛选和 100 条批量操作', async () => {
    await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO short_links(short_code, target_url, created_by, domain_id, created_at)
      SELECT 'test_'||i, 'https://example.org/'||i, 1, 1, 1700000000+i FROM n`).run()
    await db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<101)
      INSERT INTO short_links(short_code, target_url, created_by, domain_id, created_at)
      SELECT 'own_'||i, 'https://example.org/'||i, 2, 2, 1600000000+i FROM n`).run()
    const old = await db.prepare("SELECT id FROM short_links WHERE short_code = 'own_1'").first()
    assert.equal((await batch(2, 'pin', [old.id], { value: true })).count, 1)
    const ownLinks = await userRequest(2, 'links?pageSize=20')
    assert.equal(ownLinks.links.length, 20)
    assert.equal(ownLinks.links[0].id, old.id)
    assert.ok(ownLinks.total >= 101 && ownLinks.total < 110)
    assert.ok(ownLinks.links.every(row => row.created_by === 2 || row.group_id === 1))
    const id = (await db.prepare("SELECT id FROM short_links WHERE short_code = 'test_1'").first()).id
    await batch(1, 'pin', [id], { value: true })
    const first = await userRequest(1, 'links?pageSize=100')
    assert.equal(first.links[0].id, id)
    const next = await userRequest(1, 'links?page=2&pageSize=100')
    assert.equal(new Set([...first.links, ...next.links].map(link => link.id)).size, 200)
    const ids = next.links.map(row => row.id)
    assert.equal((await batch(1, 'disable', ids)).count, 100)
    assert.equal((await userRequest(1, 'links?search=test_&status=disabled')).total, 100)
    assert.equal((await batch(1, 'enable', ids)).count, 100)
    assert.equal((await batch(1, 'disable', [...ids, id])).status, 400)
    assert.equal((await request('/test_8888', { method: 'HEAD' })).status, 302)
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN SELECT sl.id FROM live_links sl
      WHERE sl.short_code = ? AND COALESCE(sl.domain_id, 0) =
        COALESCE((SELECT id FROM domains WHERE domain = ? LIMIT 1), 0) LIMIT 1`)
      .bind('test_8888', 's.test').all()
    assert.ok(results.some(step => step.detail.includes('idx_short_links_domain_code')), JSON.stringify(results))
  })
})
