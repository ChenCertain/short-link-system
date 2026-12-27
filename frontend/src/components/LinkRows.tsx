import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Copy, Eye, EyeOff, Pencil, Pin, QrCode, Star, Tags, Trash2, RotateCcw, Download } from 'lucide-react'
import { Badge, Button, StatusBadge } from './ui'
import { ConfirmDialog } from './ConfirmDialog'
import { ExpiryField } from './EditLinkModal'
import { linksApi } from '@/lib/api'
import { useToast } from './Toast'
import type { LinkTag, ShortLink, LinkAction } from '@/lib/types'
import { buildShortUrl, copyText, formatDateTime, localInputToTimestamp, cn } from '@/lib/utils'
import { tagColors, exportLinks } from '@/lib/linkLibrary'

const labels = {
  trash: '移入回收站', purge: '彻底删除', restore: '恢复', enable: '启用', disable: '停用', expiry: '修改有效期',
}
type Operation = keyof typeof labels

interface Props {
  links: ShortLink[]
  tags: LinkTag[]
  paths: Map<number, string>
  view: string
  loading: boolean
  edit: (link: ShortLink) => void
  qr: (link: ShortLink) => void
  openTags: (links: ShortLink[]) => void
  filterTag: (id: number) => void
  refresh: () => void
}

export function LinkRows({ links, tags, paths, view, loading, edit, qr, openTags, filterTag, refresh }: Props) {
  const { show } = useToast()
  const location = useLocation()
  const [selected, setSelected] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [expiry, setExpiry] = useState('')
  const [dialog, setDialog] = useState<{ action: Operation; rows: ShortLink[] }>()
  const trash = view === 'trash'
  const chosen = links.filter(row => selected.includes(row.id))
  const editable = chosen.every(row => row.can_edit)
  const deletable = chosen.every(row => row.can_delete)
  const blocked = busy || loading
  const action = dialog?.action
  const ask = (action: Operation, rows = chosen) => {
    setExpiry('')
    setDialog({ action, rows })
  }

  const apply = async (rows: ShortLink[], action: LinkAction, value?: boolean) => {
    if (blocked || !rows.length) return
    const expires = localInputToTimestamp(expiry)
    if (action === 'expiry' && expiry && (!expires || expires <= Date.now() / 1000)) {
      show('请设置未来的过期时间', 'error')
      return
    }
    setBusy(true)
    try {
      await linksApi.batch(rows.map(row => row.id), action, action === 'expiry' ? { expires_at: expires } : { value })
      const text = action === 'favorite' ? (value ? '已收藏' : '已取消收藏')
        : action === 'pin' ? (value ? '已置顶' : '已取消置顶') : labels[action as Operation] + '成功'
      show(text + ' · ' + rows.length + ' 条', 'success')
      setDialog(undefined)
      setSelected([])
      refresh()
    } catch (error) {
      show((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const markUsed = (row: ShortLink) => {
    void linksApi.batch([row.id], 'recent').then(() => { if (view === 'recent') refresh() }).catch(() => undefined)
  }
  const copy = async (row: ShortLink) => {
    const ok = await copyText(buildShortUrl(row.domain_name, row.short_code))
    show(ok ? '短链已复制' : '复制失败', ok ? 'success' : 'error')
    if (ok) markUsed(row)
  }

  const iconButton = 'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-gray-500 transition-colors hover:bg-gray-100 hover:text-brand-600 disabled:opacity-40 dark:text-gray-400 dark:hover:bg-gray-800 lg:h-8 lg:w-8'
  const check = 'h-4 w-4 shrink-0 cursor-pointer rounded accent-brand-600'
  const cell = 'min-w-0 lg:table-cell lg:px-3 lg:py-3 lg:align-middle'
  return <>
    <div role="group" aria-label="批量操作" className={cn(
      'flex items-center gap-2 border-b border-gray-100 px-4 py-2 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400',
      chosen.length > 0 && 'sticky top-[53px] z-10 overflow-x-auto whitespace-nowrap bg-white shadow-sm dark:bg-gray-900 lg:top-0 lg:flex-wrap [&>*]:shrink-0',
    )}>
      <label className="flex min-h-8 cursor-pointer items-center gap-2">
        <input type="checkbox" className={check} checked={chosen.length === links.length}
          ref={el => { if (el) el.indeterminate = chosen.length > 0 && chosen.length < links.length }}
          disabled={blocked} onChange={e => setSelected(e.target.checked ? links.map(l => l.id) : [])} />
        {chosen.length ? '已选 ' + chosen.length + ' 条' : '全选本页'}
      </label>
      {chosen.length > 0 && <>
        {!trash && <>
          <Button size="sm" variant="outline" disabled={blocked || !editable} onClick={() => ask('enable')}>启用</Button>
          <Button size="sm" variant="outline" disabled={blocked || !editable} onClick={() => ask('disable')}>停用</Button>
          <Button size="sm" variant="outline" disabled={blocked || !editable} onClick={() => ask('expiry')}>修改有效期</Button>
          <Button size="sm" variant="outline" disabled={blocked} onClick={() => openTags(chosen)}>设置标签</Button>
          <Button size="sm" variant="outline" disabled={blocked} onClick={() => apply(chosen, 'favorite', !chosen.every(l => l.favorite))}>
            {chosen.every(l => l.favorite) ? '取消收藏' : '收藏'}
          </Button>
          <Button size="sm" variant="outline" disabled={blocked} onClick={() => exportLinks(chosen, tags)}><Download className="h-3.5 w-3.5" />导出 CSV</Button>
        </>}
        {trash && <Button size="sm" variant="outline" disabled={blocked || !editable || !deletable} onClick={() => ask('restore')}>恢复</Button>}
        <Button variant="outline" className="text-red-600 dark:text-red-400" size="sm" disabled={blocked || !deletable}
          onClick={() => ask(trash ? 'purge' : 'trash')}>{trash ? '彻底删除' : '移入回收站'}</Button>
        <Button size="sm" variant="ghost" onClick={() => setSelected([])}>取消选择</Button>
        {(!editable || !deletable) && <span>所选短链的权限不同，部分操作不可用</span>}
      </>}
      {loading && <span role="status" className="ml-auto text-brand-600">正在更新…</span>}
    </div>
    <div aria-busy={loading} className="overflow-x-auto">
      <table className="block w-full text-sm lg:table lg:table-fixed">
        <thead className="hidden bg-gray-50 text-left text-xs text-gray-500 dark:bg-gray-800/50 dark:text-gray-400 lg:table-header-group">
          <tr>
            <th className="px-3 py-3 font-medium">短链 / 名称</th>
            <th className="w-[23%] px-3 font-medium">目标链接 / 项目组</th>
            <th className="w-28 px-3 font-medium">状态 / 访问</th>
            <th className="hidden w-40 px-3 font-medium xl:table-cell">{trash ? '清理时间' : '创建人 / 时间'}</th>
            <th className="w-[224px] px-3 text-right font-medium">操作</th>
          </tr>
        </thead>
        <tbody className="grid gap-3 bg-gray-50/70 p-3 dark:bg-gray-950/40 sm:grid-cols-2 lg:table-row-group lg:divide-y lg:divide-gray-100 lg:bg-transparent lg:p-0 lg:dark:divide-gray-800 lg:dark:bg-transparent">
          {links.map(row => {
            const checked = selected.includes(row.id)
            const group = row.group_id ? paths.get(row.group_id) || row.group_name : ''
            const cleanup = row.deleted_at ? formatDateTime(row.deleted_at + 30 * 86400) : ''
            const active = row.status === 'active'
            return (
              <tr key={row.id} className={cn('block min-w-0 space-y-2 rounded-xl border border-gray-200 bg-white p-3 dark:border-gray-800 dark:bg-gray-900 lg:table-row lg:space-y-0 lg:rounded-none lg:border-0 lg:p-0 lg:hover:bg-gray-50 dark:lg:hover:bg-gray-800/50',
                checked && 'bg-brand-50/70 dark:bg-brand-900/20')}>
                <td className={cn(cell, 'block')}>
                  <div className="flex items-center gap-2">
                    <input aria-label={'选择 /' + row.short_code} className={cn(check, 'scroll-mt-32')} type="checkbox" checked={checked} disabled={blocked}
                      onChange={() => setSelected(checked ? selected.filter(id => id !== row.id) : [...selected, row.id])} />
                    {trash ? <span className="truncate font-medium">/{row.short_code}</span> :
                      <Link className="min-w-0 truncate font-medium text-brand-600 hover:underline dark:text-brand-400"
                        title={'/' + row.short_code} to={'/dashboard/links/' + row.id} state={{ from: location.pathname + location.search }}
                        onClick={() => markUsed(row)}>/{row.short_code}</Link>}
                    {!trash && <>
                      <button className={cn(iconButton, 'ml-auto h-8 w-8', row.favorite && 'text-amber-500 dark:text-amber-400')}
                        disabled={blocked} aria-pressed={!!row.favorite} title={row.favorite ? '取消收藏' : '收藏'}
                        onClick={() => apply([row], 'favorite', !row.favorite)}>
                        <Star className="h-4 w-4" fill={row.favorite ? 'currentColor' : 'none'} />
                      </button>
                      <button className={cn(iconButton, 'h-8 w-8', row.pinned && 'text-brand-600 dark:text-brand-400')}
                        disabled={blocked} aria-pressed={!!row.pinned} title={row.pinned ? '取消置顶' : '置顶'}
                        onClick={() => apply([row], 'pin', !row.pinned)}>
                        <Pin className="h-4 w-4" fill={row.pinned ? 'currentColor' : 'none'} />
                      </button>
                    </>}
                  </div>
                  <p className="truncate text-xs text-gray-600 dark:text-gray-300 lg:pl-6" title={row.name}>{row.name || '（未命名）'}</p>
                  <p className="truncate text-xs text-gray-400 lg:pl-6">{row.domain_name || window.location.host}</p>
                  {!!row.tag_ids?.length && <div className="mt-1 flex flex-wrap gap-1 lg:pl-6">
                    {tags.filter(tag => row.tag_ids?.includes(tag.id)).map(tag =>
                      <button key={tag.id} onClick={() => filterTag(tag.id)}
                        className={cn('max-w-full truncate rounded-md px-1.5 py-0.5 text-xs', tagColors[tag.color].badge)}>{tag.name}</button>)}
                  </div>}
                </td>
                <td className={cn(cell, 'block text-xs')}>
                  <a className="block truncate text-gray-600 hover:text-brand-600 dark:text-gray-300" title={row.target_url}
                    href={row.target_url} target="_blank" rel="noreferrer">{row.target_url}</a>
                  <p className="mt-1 truncate text-gray-400" title={group || ''}>{group || '个人短链'}</p>
                  {!trash && row.expires_at && <p className="mt-1 text-gray-500">{formatDateTime(row.expires_at)} 到期</p>}
                  {trash && <p className="mt-1 text-amber-600 xl:hidden">{cleanup} 起清理</p>}
                </td>
                <td className={cn(cell, 'block')}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge status={row.status} />
                    {row.review_status === 'pending' && <Badge tone="yellow">待审核</Badge>}
                    {row.review_status === 'rejected' && <Badge tone="red">已驳回</Badge>}
                    <span className="text-xs text-gray-500 dark:text-gray-400">{row.click_count} 次访问</span>
                  </div>
                  {row.review_status === 'rejected' && row.review_note && <p className="mt-1 break-all text-xs text-red-500">{row.review_note}</p>}
                </td>
                <td className="hidden px-3 text-xs text-gray-500 dark:text-gray-400 xl:table-cell">
                  <p className="truncate">{row.creator_name || '-'}</p>
                  <p className="mt-1">{cleanup || formatDateTime(row.created_at)}</p>
                </td>
                <td className={cn(cell, 'block border-t border-gray-100 pt-1 dark:border-gray-800 lg:border-none')}>
                  <div className="flex flex-wrap items-center justify-between lg:justify-end">
                    {trash ? <>
                      {row.can_delete && row.can_edit && <Button variant="ghost" size="sm" disabled={blocked} onClick={() => ask('restore', [row])}>
                        <RotateCcw className="h-4 w-4" />恢复</Button>}
                      {row.can_delete && <Button variant="ghost" className="text-red-600 dark:text-red-400" size="sm" disabled={blocked} onClick={() => ask('purge', [row])}>彻底删除</Button>}
                    </> : <>
                      <button className={iconButton} title="复制短链" onClick={() => copy(row)}><Copy className="h-4 w-4" /></button>
                      <button className={iconButton} title="二维码" onClick={() => { qr(row); markUsed(row) }}><QrCode className="h-4 w-4" /></button>
                      <button className={iconButton} title="设置标签" disabled={blocked} onClick={() => openTags([row])}><Tags className="h-4 w-4" /></button>
                      {row.can_edit && <>
                        <button className={iconButton} disabled={blocked} title={active ? '停用' : '启用'}
                          onClick={() => ask(active ? 'disable' : 'enable', [row])}>
                          {active ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                        <button className={iconButton} disabled={blocked} title="编辑" onClick={() => edit(row)}><Pencil className="h-4 w-4" /></button>
                      </>}
                      {row.can_delete && <button className={cn(iconButton, 'hover:text-red-600')} disabled={blocked} title="移入回收站" onClick={() => ask('trash', [row])}><Trash2 className="h-4 w-4" /></button>}
                    </>}
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
    {dialog && action && <ConfirmDialog open loading={busy} title={labels[action]} confirmText={labels[action]}
      variant={action === 'purge' || action === 'trash' || action === 'disable' ? 'danger' : 'primary'}
      description={dialog.rows.length === 1 ? '短链 /' + dialog.rows[0].short_code : '已选中 ' + dialog.rows.length + ' 条短链'}
      onCancel={() => setDialog(undefined)} onConfirm={() => apply(dialog.rows, action)}>
      {action === 'expiry' && <ExpiryField id="new-expiry" value={expiry} onChange={setExpiry} />}
      <p className="text-sm text-gray-500 dark:text-gray-400">{{
        trash: '短链将停止跳转，短码与访问记录在回收站保留 30 天。',
        purge: '将永久清除短链和访问记录，释放短码。此操作不可撤销。',
        restore: '保留原有审核状态、密码、启停状态和过期时间。',
        enable: '已过期的短链将改为长期有效。仍须通过审核才能跳转。',
        disable: '停用后短链将停止跳转，可再次启用。',
        expiry: '更新过期时间会重新启用已过期短链，已停用的短链保持停用。',
      }[action]}</p>
    </ConfirmDialog>}
  </>
}
