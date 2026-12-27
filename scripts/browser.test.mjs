import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { chromium } from 'playwright-core'
import { setup } from './fixture.mjs'

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' }

test('生产构建与本地 Worker、D1 联调', { timeout: 90000 }, async t => {
  const { mf, db, tokenFor } = await setup(t, async path => {
    if (path === '/') path = '/index.html'
    if (!/^\/(?:assets\/)?[\w.-]+\.(js|css|html|svg)$/.test(path)) return new Response(null, { status: 404 })
    return new Response(await readFile('frontend/dist' + path), { headers: { 'Content-Type': types[extname(path)] } })
  })
  await db.batch([
    db.prepare("UPDATE short_links SET short_code = 'sample', name = '=测试,示例' WHERE id = 2"),
    db.prepare("UPDATE short_links SET name = '一条比较长的短链名称，用来测试移动端的显示' WHERE id = 1"),
    db.prepare("UPDATE system_config SET value = 'true' WHERE key = 'initialized'"),
  ])
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') })
  t.after(() => browser.close())
  const base = (await mf.ready).origin
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  const initialRequests = []
  const track = request => initialRequests.push(new URL(request.url()).pathname)
  page.on('request', track)
  page.on('pageerror', e => errors.push(e.message))
  page.on('response', response => { if (response.status() >= 500) errors.push(response.url()) })
  page.setDefaultTimeout(7000)
  await page.addInitScript(token => localStorage.setItem('sl_token', token), await tokenFor(1))
  const button = name => page.getByRole('button', { name, exact: true })
  const field = name => page.getByLabel(name, { exact: true })
  const row = code => page.locator('tbody tr').filter({ has: field('选择 /' + code) })
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click()
  const visible = async code => {
    await row(code).waitFor()
    await page.locator('[aria-busy="false"]').waitFor()
  }
  await page.goto(base + '/dashboard/links')
  await visible('sample')
  page.off('request', track)
  await t.test('列表首屏请求数与按需加载', () => {
    assert.deepEqual(initialRequests.filter(p => p.startsWith('/api/')).sort(), [
      '/api/auth/me', '/api/links', '/api/links/filter-options',
    ])
    const scripts = initialRequests.filter(p => p.endsWith('.js'))
    assert.ok(scripts.length <= 11, scripts.join(', '))
    assert.ok(!scripts.some(p => /\/(Analytics|TagDialog|LinkDetail|browser)-/.test(p)))
  })
  await t.test('桌面与手机排版、深色主题', async () => {
    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 860 })
      await page.emulateMedia({ colorScheme: width < 500 ? 'dark' : 'light' })
      await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, width < 500)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const overflows = await page.evaluate(() => [...document.querySelectorAll('main, main > div, table, tbody, [aria-busy], nav[aria-label="短链分类"]')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.tagName + ':' + el.scrollWidth + '/' + el.clientWidth))
      assert.deepEqual(overflows, [], '宽度 ' + width + ' 存在溢出 ' + overflows)
      assert.ok((await row('sample').getByTitle('移入回收站').boundingBox()).x < width)
    }
  })
  await t.test('手机收藏、置顶、最近使用和二维码', async () => {
    await row('sample').getByTitle('收藏').click()
    await row('sample').getByTitle('取消收藏').waitFor()
    await button('收藏').first().click()
    await visible('sample')
    assert.equal(await page.locator('tbody tr').count(), 1)
    await row('sample').getByTitle('置顶').click()
    await row('sample').getByTitle('取消置顶').waitFor()
    await button('全部').click()
    await visible('abc')
    assert.ok(await page.locator('tbody tr').first().getByTitle('/sample').count())
    await row('sample').getByTitle('二维码').click()
    await page.getByAltText('二维码').waitFor()
    await page.keyboard.press('Escape')
    await button('最近使用').click()
    await visible('sample')
    await button('全部').click()
    await visible('abc')
  })
  await t.test('自定义标签、筛选和快捷键', async () => {
    await row('sample').getByTitle('设置标签').click()
    await field('标签名称').fill('推广')
    await button('紫色').click()
    await button('创建并添加').click()
    await page.getByRole('dialog').getByText('推广', { exact: true }).waitFor()
    await button('完成').click()
    await row('sample').getByText('推广').click()
    await visible('sample')
    assert.equal(await page.locator('tbody tr').count(), 1)
    await button('重置筛选').click()
    await visible('abc')
    await page.keyboard.press('Control+k')
    assert.equal(await page.evaluate(() => document.activeElement.id), 'link-search')
    await field('搜索短链').fill('不匹配')
    await page.getByText('没有匹配的短链').waitFor()
    await field('搜索短链').fill('推广')
    await visible('sample')
    assert.equal(await page.locator('tbody tr').count(), 1)
    await button('重置筛选').click()
    await visible('abc')
  })
  await t.test('手机多选后滚动列表仍可操作', async () => {
    await page.setViewportSize({ width: 320, height: 560 })
    await field('选择 /sample').check()
    await row('abc').evaluate(el => el.scrollIntoView({ block: 'end' }))
    const bar = page.getByRole('group', { name: '批量操作' })
    const box = await bar.boundingBox()
    assert.ok(box.y >= 52 && box.y + box.height < 190 && box.width <= 320)
    await bar.getByText('取消选择').click()
    assert.equal(await field('选择 /sample').isChecked(), false)
  })
  await t.test('批量导出、停用、有效期、回收和恢复', async () => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const select = async () => {
      await field('选择 /sample').check()
      await field('选择 /abc').check()
    }
    await select()
    const download = page.waitForEvent('download')
    await button('导出 CSV').click()
    const csv = await readFile(await (await download).path(), 'utf8')
    assert.ok(csv.includes("'=测试,示例") && csv.includes('推广') && !csv.includes('private'))
    await page.getByText('停用', { exact: true }).first().click()
    await confirm('停用')
    await row('abc').getByText('已停用').waitFor()
    await select()
    await button('修改有效期').click()
    await button('自定义').click()
    await confirm('修改有效期')
    await row('abc').getByText(/ 到期$/).waitFor()
    await select()
    await page.getByText('移入回收站', { exact: true }).first().click()
    await confirm('移入回收站')
    await row('abc').waitFor({ state: 'detached' })
    await button('回收站').click()
    await visible('abc')
    await row('abc').getByText('恢复').click()
    await confirm('恢复')
    await row('abc').waitFor({ state: 'detached' })
    await row('sample').getByText('彻底删除').click()
    await confirm('彻底删除')
    await page.getByText('回收站为空').waitFor()
    await button('全部').click()
    await visible('abc')
    await row('abc').getByText('已停用').waitFor()
  })
  await t.test('新建、粘贴协议、筛选、详情返回和重新加载', async () => {
    await button('创建短链').click()
    await page.locator('#target').fill('http://example.org/path')
    assert.equal(await field('协议').inputValue(), 'http')
    await page.locator('#alias').fill('fresh')
    await confirm('创建')
    await page.getByText('创建成功：', { exact: false }).waitFor()
    await page.keyboard.press('Escape')
    await visible('fresh')
    await field('搜索短链').fill('https://s.test/fresh')
    await page.waitForURL(/q=/)
    await visible('fresh')
    assert.equal(await page.locator('tbody tr').count(), 1)
    await row('fresh').getByTitle('/fresh').click()
    await page.getByText('返回短链列表').click()
    await visible('fresh')
    assert.equal(await field('搜索短链').inputValue(), 'https://s.test/fresh')
    await page.reload()
    await visible('fresh')
    assert.equal(await page.locator('tbody tr').count(), 1)
  })
  await t.test('迁移期间提示并禁用登录，点击重试后恢复', async () => {
    const login = await browser.newPage({ viewport: { width: 390, height: 844 } })
    login.setDefaultTimeout(7000)
    try {
      await login.route('**/api/auth/init-status', route => route.fulfill({
        status: 503, json: { code: 'SECURITY_SCHEMA_REQUIRED', error: '数据库安全迁移未完成' },
      }), { times: 1 })
      await login.goto(base + '/login')
      await login.getByText('数据库安全迁移未完成，请联系管理员').waitFor()
      assert.ok(await login.locator('button[type=submit]').isDisabled())
      await login.getByRole('button', { name: '重试' }).click()
      await login.locator('button[type=submit]:enabled').waitFor()
      assert.equal(await login.getByRole('alert').count(), 0)
    } finally {
      await login.close()
    }
  })
  assert.deepEqual(errors, [])
})
