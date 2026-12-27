import type { LinkTag, ShortLink } from './types'
import { buildShortUrl, formatDateTime } from './utils'

export const tagColors = {
  blue: { label: '蓝色', dot: 'bg-blue-500', badge: 'bg-blue-50 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300' },
  green: { label: '绿色', dot: 'bg-emerald-500', badge: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' },
  amber: { label: '橙色', dot: 'bg-amber-500', badge: 'bg-amber-50 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  rose: { label: '红色', dot: 'bg-rose-500', badge: 'bg-rose-50 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' },
  violet: { label: '紫色', dot: 'bg-violet-500', badge: 'bg-violet-50 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300' },
  gray: { label: '灰色', dot: 'bg-gray-500', badge: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300' },
}

export function exportLinks(items: ShortLink[], tags: LinkTag[]) {
  function field(value: string | number) {
    const text = String(value)
    const safe = /^\s*[=+\-@\t\r\n]/.test(text) ? "'" + text : text
    return '"' + safe.replace(/"/g, '""') + '"'
  }
  const rows = [
    ['名称', '短链', '目标链接', '项目组', '创建人', '状态', '审核', '访问次数', '创建时间', '到期时间', '标签'],
    ...items.map(item => [item.name, buildShortUrl(item.domain_name, item.short_code), item.target_url,
      item.group_name || '', item.creator_name || '',
      { active: '活跃', disabled: '已停用', expired: '已过期' }[item.status],
      item.review_status === 'pending' ? '待审核' : item.review_status === 'rejected' ? '已驳回' : '已通过',
      item.click_count, formatDateTime(item.created_at), item.expires_at ? formatDateTime(item.expires_at) : '长期有效',
      tags.filter(tag => item.tag_ids?.includes(tag.id)).map(tag => tag.name).join('、')]),
  ]
  const blob = new Blob(['\uFEFF', rows.map(row => row.map(field).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = '短链-' + new Date().toISOString().slice(0, 10) + '.csv'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 10000)
}
