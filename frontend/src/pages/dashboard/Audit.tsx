import { useCallback, useEffect, useState } from 'react'
import { ScrollText } from 'lucide-react'
import { auditApi } from '@/lib/api'
import type { AuditLog } from '@/lib/types'
import { Badge, Button, Card, EmptyState, ErrorText, Input, LoadingBlock, Select } from '@/components/ui'
import { ACTION_LABELS, actionLabel, describeDetail, targetTypeLabel } from '@/lib/audit'
import { formatDateTime } from '@/lib/utils'

export default function Audit() {
  const [logs, setLogs] = useState<AuditLog[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [action, setAction] = useState('')
  const [keyword, setKeyword] = useState('')
  const [appliedKeyword, setAppliedKeyword] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const pageSize = 30
  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await auditApi.list({ page, pageSize, action, keyword: appliedKeyword })
      // 末页被过滤/清空时自动回退一页，避免停在「暂无操作记录」且分页条消失
      if (data.logs.length === 0 && page > 1 && data.total > 0) {
        setPage((prev) => Math.max(1, prev - 1))
        return
      }
      setLogs(data.logs)
      setTotal(data.total)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }, [page, action, appliedKeyword])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold text-gray-900 dark:text-gray-100">
            <ScrollText className="h-5 w-5 text-brand-600" />
            操作审计
          </h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">共 {total} 条操作记录</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void load()}>
          刷新
        </Button>
      </div>

      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 px-4 py-3 dark:border-gray-800">
          <Select
            className="w-48"
            value={action}
            onChange={(e) => {
              setAction(e.target.value)
              setPage(1)
            }}
          >
            <option value="">全部操作</option>
            {Object.entries(ACTION_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              setPage(1)
              setAppliedKeyword(keyword.trim())
            }}
          >
            <Input
              className="w-56"
              placeholder="搜索操作人姓名 / 邮箱 / IP"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              autoComplete="off"
            />
            <Button type="submit" variant="outline" size="sm">
              搜索
            </Button>
            {appliedKeyword && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setKeyword('')
                  setAppliedKeyword('')
                  setPage(1)
                }}
              >
                清除
              </Button>
            )}
          </form>
          <span className="text-xs text-gray-400">记录登录、短链、项目组、域名与系统配置等敏感操作</span>
        </div>

        {error && (
          <div className="px-4 pt-3">
            <ErrorText>{error}</ErrorText>
          </div>
        )}

        {loading ? (
          <LoadingBlock />
        ) : logs.length === 0 ? (
          <EmptyState title="暂无操作记录" description="系统会自动记录管理员与用户的敏感操作" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm md:min-w-[640px]">
                <thead className="bg-gray-50 text-left text-xs uppercase tracking-wide text-gray-500 dark:bg-gray-800/50 dark:text-gray-400">
                  <tr>
                    <th className="hidden px-4 py-3 font-medium sm:table-cell">时间</th>
                    <th className="px-4 py-3 font-medium">操作人</th>
                    <th className="px-4 py-3 font-medium">操作</th>
                    <th className="hidden px-4 py-3 font-medium md:table-cell">对象</th>
                    <th className="hidden px-4 py-3 font-medium sm:table-cell">IP / 归属地</th>
                    <th className="hidden px-4 py-3 font-medium xl:table-cell">详情</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-800">
                  {logs.map((log) => (
                    <tr key={log.id} className="hover:bg-gray-50 dark:hover:bg-gray-800/40">
                      <td className="hidden whitespace-nowrap px-4 py-3 text-xs text-gray-500 sm:table-cell dark:text-gray-400">
                        {formatDateTime(log.timestamp)}
                      </td>
                      <td className="px-4 py-3">
                        <p className="text-gray-700 dark:text-gray-300">{log.user_name || log.user_email || '-'}</p>
                        <p className="truncate text-xs text-gray-400">{log.user_email}</p>
                        {/* 移动端：在操作人下方补充时间与 IP */}
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-gray-400 sm:hidden">
                          <span>{formatDateTime(log.timestamp)}</span>
                          <span className="font-mono">{log.ip || '-'}</span>
                          <span>{log.location || '未知归属地'}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone="blue">{actionLabel(log.action)}</Badge>
                        {log.target_type && (
                          <p className="mt-0.5 truncate text-[11px] text-gray-400 md:hidden" title={`${targetTypeLabel(log.target_type)}${log.target_id ? ` #${log.target_id}` : ''}`}>
                            {targetTypeLabel(log.target_type)}{log.target_id ? ` #${log.target_id}` : ''}
                          </p>
                        )}
                      </td>
                      <td className="hidden px-4 py-3 text-xs text-gray-500 dark:text-gray-400 md:table-cell">
                        {log.target_type
                          ? `${targetTypeLabel(log.target_type)}${log.target_id ? ` #${log.target_id}` : ''}`
                          : '-'}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-xs sm:table-cell">
                        <p className="font-mono text-gray-600 dark:text-gray-400">{log.ip || '-'}</p>
                        <p className="text-gray-400">{log.location || '未知归属地'}</p>
                      </td>
                      <td className="hidden max-w-[320px] px-4 py-3 xl:table-cell">
                        <p
                          className="truncate text-xs text-gray-500 dark:text-gray-400"
                          title={describeDetail(log.detail)}
                        >
                          {describeDetail(log.detail)}
                        </p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between border-t border-gray-100 px-4 py-3 text-sm dark:border-gray-800">
              <span className="text-gray-500 dark:text-gray-400">
                第 {page} / {totalPages} 页
              </span>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  上一页
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => p + 1)}
                >
                  下一页
                </Button>
              </div>
            </div>
          </>
        )}
      </Card>
    </div>
  )
}
