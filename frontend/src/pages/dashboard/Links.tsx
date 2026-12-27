import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { Clock, Link2, Plus, Search, SlidersHorizontal, Star, Tags, Trash2, Upload } from 'lucide-react'
import { LinkRows } from '@/components/LinkRows'
import { groupsApi, linksApi } from '@/lib/api'
import type { ShortLink } from '@/lib/types'
import {
  Button,
  Card,
  EmptyState,
  ErrorText,
  Input,
  Label,
  LoadingBlock,
  Modal,
  Select,
  Textarea,
} from '@/components/ui'
import { QRCodeModal } from '@/components/QRCodeModal'
import {
  EditLinkModal,
  ExpiryField,
  URL_PROTOCOLS,
  splitProtocol,
  withProtocol,
} from '@/components/EditLinkModal'
import { buildGroupPaths, groupSelectOptions } from '@/lib/groups'
import { useToast } from '@/components/Toast'
import { useAuth } from '@/contexts/AuthContext'
import { buildShortUrl, cn, localInputToTimestamp } from '@/lib/utils'
import { useDebouncedValue } from '@/lib/useDebouncedValue'

const TagDialog = lazy(() => import('@/components/TagDialog'))
const views = [
  { key: '', label: '全部', icon: Link2 },
  { key: 'favorites', label: '收藏', icon: Star },
  { key: 'recent', label: '最近使用', icon: Clock },
  { key: 'trash', label: '回收站', icon: Trash2 },
]

interface LinkForm {
  target_url: string
  name: string
  custom_alias: string
  domain_id: string
  group_id: string
  password: string
  expires_at: string
  redirect_type: string
}

const emptyForm: LinkForm = {
  target_url: '',
  name: '',
  custom_alias: '',
  domain_id: '',
  group_id: '',
  password: '',
  expires_at: '',
  redirect_type: '302',
}

function absoluteUrl(link: ShortLink) {
  // 统一走 buildShortUrl：按当前页面协议生成，避免 http 部署下复制出 https 地址
  return buildShortUrl(link.domain_name, link.short_code)
}

export default function Links() {
  const { user } = useAuth()
  const { show } = useToast()
  const isSuperAdmin = user?.role === 'super_admin'

  const [links, setLinks] = useState<ShortLink[]>([])
  const [loadedView, setLoadedView] = useState('')
  const [total, setTotal] = useState(0)
  const [query, setQuery] = useSearchParams()
  const location = useLocation()
  const view = query.get('view') || ''
  const status = query.get('status') || ''
  const filterGroup = query.get('group') || ''
  const filterDomain = query.get('domain') || ''
  const filterCreator = query.get('creator') || ''
  const tag = query.get('tag') || ''
  const review = query.get('review') || ''
  const sort = query.get('sort') || ''
  const page = Math.min(1000, Math.max(1, Number.parseInt(query.get('page') || '1', 10) || 1))
  const pageSize = [20, 50, 100].includes(Number(query.get('size'))) ? Number(query.get('size')) : 20
  const filterCount = [status, filterGroup, filterDomain, filterCreator, tag, review].filter(Boolean).length
  const filtered = filterCount > 0
  const [expanded, setExpanded] = useState(filtered)
  const [tagItems, setTagItems] = useState<ShortLink[] | null>(null)
  const [search, setSearch] = useState(query.get('q') || '')
  const debouncedSearch = useDebouncedValue(search, 300)
  const change = useCallback((key: string, value: string) => {
    setQuery(previous => {
      const next = new URLSearchParams(previous)
      if (key !== 'page') next.delete('page')
      if (value) next.set(key, value)
      else next.delete(key)
      return next
    }, { replace: true })
  }, [setQuery])
  const setPage = (n: number) => {
    change('page', String(n))
    pageTop.current?.scrollIntoView()
  }
  const keyword = query.get('q') || ''
  useEffect(() => {
    if (debouncedSearch === search && debouncedSearch.trim() !== keyword) change('q', debouncedSearch.trim())
  }, [debouncedSearch, search, keyword, change])
  useEffect(() => {
    if (location.state?.focusSearch) document.getElementById('link-search')?.focus()
  }, [location.state])
  const [filterOptions, setFilterOptions] = useState<Awaited<ReturnType<typeof linksApi.filterOptions>>>({
    groups: [], domains: [], creators: [], tags: [], default_redirect_type: '302',
  })
  const [optionsState, setOptionsState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [revision, setRevision] = useState(0)
  const reloadLinks = () => setRevision((value) => value + 1)
  const domainRequest = useRef(0)
  const optionsRequest = useRef(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')


  const { domains, default_redirect_type: defaultRedirectType } = filterOptions
  // 当前所选项目组可用的短链域名
  const [groupDomains, setGroupDomains] = useState<{ id: number; domain: string; is_default_short_link: number }[]>([])
  const [groupDomainsLoading, setGroupDomainsLoading] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [createForm, setCreateForm] = useState<LinkForm>(emptyForm)
  const [createProtocol, setCreateProtocol] = useState<string>('https')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState('')
  const [createdUrl, setCreatedUrl] = useState('')

  // 编辑弹窗状态由 EditLinkModal 内部维护，这里只记录当前编辑的短链
  const [editing, setEditing] = useState<ShortLink | null>(null)

  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [importing, setImporting] = useState(false)
  // 逐条失败明细：只报「成功/失败条数」用户无法定位问题行
  const [importFailures, setImportFailures] = useState<{ target_url: string; error?: string }[]>([])

  const [qrLink, setQrLink] = useState<ShortLink | null>(null)

  const pageTop = useRef<HTMLDivElement>(null)

  const totalPages = Math.min(1000, Math.max(1, Math.ceil(total / pageSize)))
  const groupOptions = useMemo(() => groupSelectOptions(filterOptions.groups)
    .map(g => ({ id: g.id, label: '　'.repeat(g.depth) + g.label })), [filterOptions.groups])
  const groups = useMemo(() => groupOptions.map(({ id, label }) => ({ id, name: label })), [groupOptions])

  // 项目组完整路径（父组 / 子组），用于表格展示
  const groupPathMap = useMemo(() => buildGroupPaths(filterOptions.groups), [filterOptions.groups])

  // 含有子组的项目组（筛选时提示会连带查询子组）
  const parentGroupIds = useMemo(
    () => new Set(filterOptions.groups.filter((group) => group.parent_id).map((group) => group.parent_id as number)),
    [filterOptions.groups],
  )

  // 平台默认短链域名；未设置为空字符串，表示暂无默认域名
  const globalDefaultDomainId = useMemo(() => {
    const target = domains.find((d) => d.is_default_short_link === 1)
    return target ? String(target.id) : ''
  }, [domains])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function loadLinks() {
      setLoading(true)
      setError('')
      try {
        const data = await linksApi.list({
          page,
          pageSize,
          search: keyword,
          tag, review, sort, view,
          status,
          groupId: filterGroup ? Number(filterGroup) : undefined,
          domainId: filterDomain ? Number(filterDomain) : undefined,
          creatorId: filterCreator ? Number(filterCreator) : undefined,
        }, signal)
        if (signal.aborted) return
        // 末页被删空时自动回退一页，否则会停在「暂无短链」且分页条消失
        if (data.links.length === 0 && page > 1) {
          setPage(Math.max(1, Math.ceil(data.total / pageSize)))
          return
        }
        setLoadedView(view)
        setLinks(data.links)
        setTotal(data.total)
      } catch (err) {
        if (!signal.aborted) setError((err as Error).message)
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }
    void loadLinks()
    return () => controller.abort()
  }, [page, pageSize, keyword, status, filterGroup, filterDomain, filterCreator, tag, review, sort, view, revision])

  const inTrash = view === 'trash'
  const loadFilterOptions = useCallback(async () => {
    const seq = ++optionsRequest.current
    setOptionsState('loading')
    try {
      const data = await linksApi.filterOptions(inTrash)
      if (seq !== optionsRequest.current) return
      setFilterOptions(data)
      setOptionsState('ready')
    } catch {
      if (seq === optionsRequest.current) setOptionsState('failed')
    }
  }, [inTrash])

  useEffect(() => {
    void loadFilterOptions()
  }, [loadFilterOptions])

  const loadGroupDomains = useCallback(async (groupId: string) => {
    const seq = ++domainRequest.current
    if (!groupId) {
      setGroupDomainsLoading(false)
      setGroupDomains([])
      return
    }
    setGroupDomainsLoading(true)
    try {
      const data = await groupsApi.availableDomains(Number(groupId))
      if (seq !== domainRequest.current) return
      setGroupDomains(data.domains)
      // 仅当项目组设置了默认域名时才自动选中，否则留空交由用户选择
      const preferred = data.domains.find((d) => d.is_default_short_link === 1)
      setCreateForm((prev) =>
        prev.group_id === groupId ? { ...prev, domain_id: preferred ? String(preferred.id) : '' } : prev,
      )
    } catch {
      if (seq !== domainRequest.current) return
      setGroupDomains([])
      setCreateError('域名加载失败，请重新选择项目组')
    } finally {
      if (seq === domainRequest.current) setGroupDomainsLoading(false)
    }
  }, [])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (creating || groupDomainsLoading) return
    setCreateError('')

    if (!splitProtocol(createForm.target_url).rest.trim()) {
      setCreateError('请填写目标链接')
      return
    }
    const aliasInput = createForm.custom_alias.trim()
    if (aliasInput) {
      if (aliasInput.length > 64) {
        setCreateError('自定义别名最长 64 个字符')
        return
      }
      if (!/^[\p{L}\p{N}_-]+$/u.test(aliasInput)) {
        setCreateError('自定义别名只能包含中文、字母、数字、下划线和短横线')
        return
      }
      if (['login', 'init', 'dashboard', 'api', 'assets', 'cdn-cgi'].includes(aliasInput.toLowerCase())) {
        setCreateError('该别名是系统保留路径，请更换')
        return
      }
    }
    if (createForm.group_id && !groupDomainsLoading && groupDomains.length === 0) {
      setCreateError('该项目组暂无可用域名，请联系超级管理员绑定域名')
      return
    }
    if (createForm.group_id && !createForm.domain_id) {
      setCreateError('该项目组未设置默认域名，请选择要使用的短链域名')
      return
    }

    setCreating(true)
    try {
      const result = await linksApi.create({
        target_url: createForm.target_url.trim(),
        name: createForm.name.trim() || undefined,
        custom_alias: createForm.custom_alias.trim() || undefined,
        domain_id: createForm.domain_id ? Number(createForm.domain_id) : undefined,
        group_id: createForm.group_id ? Number(createForm.group_id) : undefined,
        password: createForm.password || undefined,
        expires_at: localInputToTimestamp(createForm.expires_at) ?? undefined,
        redirect_type: Number(createForm.redirect_type),
      })
      setCreatedUrl(new URL(result.short_url, window.location.origin).href)
      setCreateForm({ ...emptyForm, redirect_type: defaultRedirectType })
      setCreateProtocol('https')
      setGroupDomains([])
      void loadFilterOptions()
      if (result.review_status === 'pending') {
        show('已提交审核，管理员通过后即可访问', 'info')
      } else {
        show('短链创建成功', 'success')
      }
      if (location.search) {
        setSearch('')
        setQuery({}, { replace: true })
      } else reloadLinks()
    } catch (err) {
      setCreateError((err as Error).message)
    } finally {
      setCreating(false)
    }
  }

  // 每行格式：目标链接[,名称[,自定义别名]]
  // 只按「首个逗号」切分 URL，避免 https://x/p?ids=1,2,3 这类地址被截断
  const parseImportLine = (line: string) => {
    const firstComma = line.indexOf(',')
    if (firstComma === -1) return { target_url: line.trim(), name: undefined, custom_alias: undefined }
    const target = line.slice(0, firstComma).trim()
    const rest = line.slice(firstComma + 1)
    const secondComma = rest.indexOf(',')
    const name = (secondComma === -1 ? rest : rest.slice(0, secondComma)).trim()
    const alias = (secondComma === -1 ? '' : rest.slice(secondComma + 1)).trim()
    return { target_url: target, name: name || undefined, custom_alias: alias || undefined }
  }

  const handleImport = async () => {
    const lines = importText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
    if (lines.length === 0) return
    if (lines.length > 500) {
      show('单次最多导入 500 条，请分批导入', 'error')
      return
    }

    const payload = lines.map(parseImportLine)

    setImporting(true)
    setImportFailures([])
    try {
      const result = await linksApi.batchImport(payload)
      const failed = result.results.filter((r) => !r.success)
      const ok = result.results.length - failed.length
      show(`导入完成：成功 ${ok} 条，失败 ${failed.length} 条`, ok > 0 ? 'success' : 'error')
      reloadLinks()
      if (failed.length > 0) {
        // 后端按输入顺序返回。保留原始行，重试时不重复导入已成功的短链。
        setImportText(lines.filter((_, index) => !result.results[index]?.success).join('\n'))
        setImportFailures(failed.slice(0, 50).map((r) => ({ target_url: r.target_url, error: r.error })))
        return
      }
      setImportOpen(false)
      setImportText('')
    } catch (err) {
      show((err as Error).message, 'error')
    } finally {
      setImporting(false)
    }
  }

  return (
    <div ref={pageTop} className="scroll-mt-16 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">短链管理</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{loading || loadedView !== view ? '正在加载…' : '共 ' + total + ' 条短链'}</p>
        </div>
        <div className="flex gap-2">
          {isSuperAdmin && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setImportFailures([])
                setImportOpen(true)
              }}
            >
              <Upload className="h-4 w-4" />
              批量导入
            </Button>
          )}
          <Button
            size="sm"
            disabled={optionsState !== 'ready'}
            onClick={() => {
              setCreateOpen(true)
              setCreatedUrl('')
              setCreateError('')
              setCreateForm((prev) => ({ ...prev, redirect_type: defaultRedirectType }))
              // 有项目组则加载组内域名；否则回落到平台默认域名（未设置则为空）
              if (createForm.group_id) {
                void loadGroupDomains(createForm.group_id)
              } else {
                setGroupDomains([])
                setCreateForm((prev) => ({
                  ...prev,
                  domain_id: globalDefaultDomainId,
                  redirect_type: defaultRedirectType,
                }))
              }
            }}
          >
            <Plus className="h-4 w-4" />
            创建短链
          </Button>
        </div>
      </div>

      <Card>
        <div className="space-y-3 border-b border-gray-100 p-4 dark:border-gray-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <nav aria-label="短链分类" className="flex max-w-full gap-1 overflow-x-auto rounded-lg bg-gray-100 p-1 dark:bg-gray-800">
              {views.map(({ key, label, icon: Icon }) => (
                <button key={key} aria-pressed={view === key}
                  className={cn('flex shrink-0 items-center gap-1.5 rounded-md px-2 py-2 text-xs font-medium transition-colors sm:px-3 sm:text-sm',
                    view === key ? 'bg-white text-brand-700 shadow-sm dark:bg-gray-700 dark:text-brand-300'
                      : 'text-gray-600 hover:text-brand-600 dark:text-gray-400')}
                  onClick={() => {
                    setSearch('')
                    setQuery(key ? { view: key } : {}, { replace: true })
                  }}>
                  <Icon className="hidden h-4 w-4 sm:block" />{label}
                </button>
              ))}
            </nav>
            <Button variant="ghost" size="sm" onClick={() => setTagItems([])} disabled={optionsState !== 'ready'}>
              <Tags className="h-4 w-4" />管理标签
            </Button>
          </div>
          {view === 'trash' && <p className="text-xs leading-5 text-gray-500 dark:text-gray-400">
            回收站中的短链不会跳转。保留原短码和记录 30 天，期满自动清理。状态为删除前的设置。
          </p>}
          {view === 'recent' && <p className="text-xs text-gray-500 dark:text-gray-400">按你最近复制、打开二维码或查看详情的时间排列。</p>}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 basis-full sm:min-w-[215px] sm:flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <Input id="link-search" type="search" maxLength={512} aria-label="搜索短链" className="pl-9"
                placeholder="搜索短链或标签" title="搜索短码、名称、网址、标签或创建人" value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            <Button variant={expanded || filtered ? 'secondary' : 'outline'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              <SlidersHorizontal className="h-4 w-4" />筛选{filterCount ? ' · ' + filterCount : ''}
            </Button>
            {view !== 'recent' && <Select className="min-w-0 flex-1 sm:w-36 sm:flex-none" value={sort} aria-label="排序" onChange={e => change('sort', e.target.value)}>
              <option value="">{view === 'trash' ? '最近删除' : '最新创建'}</option>
              <option value="clicks">访问最多</option>
              <option value="expires">最早到期</option>
              <option value="updated">最近更新</option>
            </Select>}
            {(search || filtered || sort) && <Button variant="ghost" size="sm" onClick={() => {
              setSearch('')
              setQuery(view ? { view } : {}, { replace: true })
            }}>重置筛选</Button>}
          </div>
          {expanded && <div className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
            <Select aria-label="状态" value={status} onChange={e => change('status', e.target.value)}>
              <option value="">全部状态</option><option value="active">活跃</option>
              <option value="disabled">已停用</option><option value="expired">已过期</option>
            </Select>
            <Select aria-label="审核状态" value={review} onChange={e => change('review', e.target.value)}>
              <option value="">全部审核状态</option><option value="approved">已通过</option>
              <option value="pending">待审核</option><option value="rejected">已驳回</option>
            </Select>
            <Select aria-label="标签" value={tag} onChange={e => change('tag', e.target.value)}>
              <option value="">全部标签</option>
              {filterOptions.tags.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
            <Select aria-label="项目组" value={filterGroup} onChange={e => change('group', e.target.value)}>
              <option value="">全部项目组</option>
              {groupOptions.map(g => <option key={g.id} value={g.id}>{g.label}{parentGroupIds.has(g.id) ? '（含子组）' : ''}</option>)}
            </Select>
            <Select aria-label="域名" value={filterDomain} onChange={e => change('domain', e.target.value)}>
              <option value="">全部域名</option>
              {domains.map(d => <option key={d.id} value={d.id}>{d.domain}</option>)}
            </Select>
            <Select aria-label="创建人" value={filterCreator} onChange={e => change('creator', e.target.value)}>
              <option value="">全部创建人</option>
              {filterOptions.creators.map(u => <option key={u.id} value={u.id}>{u.name || u.email}</option>)}
            </Select>
          </div>}
        </div>

        {optionsState === 'failed' && (
          <div role="alert" className="flex items-center gap-3 px-4 py-3">
            <ErrorText>筛选和创建选项加载失败</ErrorText>
            <Button size="sm" variant="outline" onClick={loadFilterOptions}>重试</Button>
          </div>
        )}
        {error ? (
          <div role="alert" className="flex items-center justify-center gap-3 px-4 py-8">
            <ErrorText>{error}</ErrorText>
            <Button size="sm" variant="outline" onClick={reloadLinks}>重试</Button>
          </div>
        ) : loadedView !== view || (loading && links.length === 0) ? (
          <LoadingBlock />
        ) : links.length === 0 ? (
          keyword || filtered
            ? <EmptyState title="没有匹配的短链" description="请更换关键词或重置筛选" />
            : view === 'trash' ? <EmptyState title="回收站为空" description="删除的短链将在这里保留 30 天" />
              : view === 'favorites' ? <EmptyState title="暂无收藏" description="点击短链旁的星标即可收藏" />
                : view === 'recent' ? <EmptyState title="暂无使用记录" description="复制短链、查看二维码或详情后会显示在这里" />
                  : <EmptyState title="暂无短链" description="点击「创建短链」开始使用" />
        ) : (
          <>
            <LinkRows key={location.search} links={links} view={view} loading={loading} tags={filterOptions.tags}
              paths={groupPathMap} edit={setEditing} qr={setQrLink} openTags={setTagItems}
              filterTag={id => { setExpanded(true); change('tag', String(id)) }} refresh={reloadLinks} />
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 px-4 py-3 text-xs dark:border-gray-800">
              <span className="text-gray-500 dark:text-gray-400">第 {page} / {totalPages} 页</span>
              <div className="flex flex-wrap items-center gap-2">
                <Select aria-label="每页条数" value={pageSize} className="h-8 w-auto px-2 text-xs" onChange={e => change('size', e.target.value)}>
                  {[20, 50, 100].map(n => <option key={n} value={n}>{n} 条 / 页</option>)}
                </Select>
                <Button variant="outline" size="sm" disabled={loading || page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
                <Button variant="outline" size="sm" disabled={loading || page >= totalPages} onClick={() => setPage(page + 1)}>下一页</Button>
              </div>
            </div>
          </>
        )}
      </Card>

      {/* 创建短链 */}
      <Modal
        open={createOpen}
        closeDisabled={creating}
        onClose={() => setCreateOpen(false)}
        title="创建短链"
        footer={
          <>
            <Button variant="outline" disabled={creating} onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              onClick={handleCreate}
              loading={creating}
              disabled={groupDomainsLoading || (!!createForm.group_id && groupDomains.length === 0)}
            >
              创建
            </Button>
          </>
        }
      >
        <form onSubmit={handleCreate} className="space-y-4">
          <div>
            <Label htmlFor="target">目标链接 *</Label>
            <div className="flex gap-2">
              <Select
                aria-label="协议"
                className="w-24 shrink-0"
                value={createProtocol}
                onChange={(e) => {
                  const protocol = e.target.value
                  setCreateProtocol(protocol)
                  setCreateForm({
                    ...createForm,
                    target_url: withProtocol(protocol, splitProtocol(createForm.target_url).rest),
                  })
                }}
              >
                {URL_PROTOCOLS.map((p) => (
                  <option key={p} value={p}>
                    {p}://
                  </option>
                ))}
              </Select>
              <Input
                id="target"
                className="flex-1"
                placeholder="example.com/path"
                aria-invalid={!!createError}
                aria-describedby={createError ? 'create-error' : undefined}
                value={splitProtocol(createForm.target_url).rest}
                onChange={e => {
                  const raw = e.target.value
                  const protocol = /^https?:\/\//i.test(raw) ? splitProtocol(raw).protocol : createProtocol
                  setCreateProtocol(protocol)
                  setCreateForm({ ...createForm, target_url: withProtocol(protocol, raw) })
                }}
              />
            </div>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              默认使用 https，如目标站点仅支持 http 可切换协议
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="name">名称</Label>
              <Input
                id="name"
                placeholder="用于识别的名称"
                value={createForm.name}
                onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
              />
            </div>
            <div>
              <Label htmlFor="alias">自定义别名</Label>
              <Input
                id="alias"
                placeholder="留空自动生成"
                maxLength={64}
                aria-invalid={!!createError}
                aria-describedby={createError ? 'create-error' : undefined}
                value={createForm.custom_alias}
                onChange={(e) => setCreateForm({ ...createForm, custom_alias: e.target.value })}
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                1-64 个字符，支持中文、字母、数字、下划线和短横线
              </p>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0">
              <Label htmlFor="group">所属项目组</Label>
              <Select
                id="group"
                value={createForm.group_id}
                onChange={(e) => {
                  const gid = e.target.value
                  setCreateError('')
                  setCreateForm({
                    ...createForm,
                    group_id: gid,
                    // 切回不归属项目组时回落到平台默认域名（未设置则为空）
                    domain_id: gid ? '' : globalDefaultDomainId,
                  })
                  void loadGroupDomains(gid)
                }}
              >
                <option value="">不归属项目组</option>
                {groupOptions.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label}
                  </option>
                ))}
              </Select>
            </div>
            <div className="min-w-0">
              <Label htmlFor="domain">短链域名</Label>
              {createForm.group_id ? (
                groupDomainsLoading ? (
                  <div className="flex h-10 items-center rounded-lg border border-gray-200 px-3 text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
                    域名加载中...
                  </div>
                ) : groupDomains.length === 0 ? (
                  <div className="flex h-10 items-center rounded-lg border border-dashed border-amber-300 bg-amber-50 px-3 text-xs text-amber-700 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
                    暂无可用域名
                  </div>
                ) : (
                  <Select
                    id="domain"
                    value={createForm.domain_id}
                    onChange={(e) => setCreateForm({ ...createForm, domain_id: e.target.value })}
                  >
                    <option value="">暂无默认域名，请选择</option>
                    {groupDomains.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.domain}
                        {d.is_default_short_link ? '（默认）' : ''}
                      </option>
                    ))}
                  </Select>
                )
              ) : domains.length === 0 ? (
                <div className="flex h-10 items-center rounded-lg border border-dashed border-gray-300 bg-gray-50 px-3 text-xs text-gray-500 dark:border-gray-700 dark:bg-gray-800/40 dark:text-gray-400">
                  暂无可用域名
                </div>
              ) : (
                <Select
                  id="domain"
                  value={createForm.domain_id}
                  onChange={(e) => setCreateForm({ ...createForm, domain_id: e.target.value })}
                >
                  <option value="">{globalDefaultDomainId ? '跟随默认域名' : '暂不指定域名'}</option>
                  {domains.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.domain}
                      {d.is_default_short_link ? '（默认）' : ''}
                    </option>
                  ))}
                </Select>
              )}
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {createForm.group_id
                  ? groupDomains.length === 0 && !groupDomainsLoading
                    ? '该项目组暂未绑定域名，请联系超级管理员'
                    : groupDomains.some((d) => d.is_default_short_link === 1)
                      ? '默认使用项目组设定的默认域名，也可手动切换'
                      : '该项目组未设置默认域名，请手动选择'
                  : domains.length === 0
                    ? '你没有可用域名：需加入项目组且该项目组已绑定域名'
                    : globalDefaultDomainId
                      ? '未归属项目组时使用默认域名，也可手动切换'
                      : '未设置默认域名，请手动选择'}
              </p>
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ExpiryField
              id="expires"
              value={createForm.expires_at}
              onChange={(value) => setCreateForm({ ...createForm, expires_at: value })}
            />
            <div className="min-w-0">
              <Label htmlFor="redirect">跳转类型</Label>
              <Select
                id="redirect"
                value={createForm.redirect_type}
                onChange={(e) => setCreateForm({ ...createForm, redirect_type: e.target.value })}
              >
                <option value="302">302 临时跳转（推荐）</option>
                <option value="301">301 永久跳转</option>
              </Select>
            </div>
          </div>
          <div>
            <Label htmlFor="pwd">访问密码（可选）</Label>
            <Input
              id="pwd"
              type="password"
              placeholder="设置后访问短链需要输入密码"
              aria-invalid={!!createError}
              aria-describedby={createError ? 'create-error' : undefined}
              value={createForm.password}
              onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })}
            />
          </div>

          {/* 错误文案 id 与上面各字段的 aria-describedby 对应（屏幕阅读器可读出具体原因） */}
          <div id="create-error">{createError && <ErrorText>{createError}</ErrorText>}</div>

          {createdUrl && (
            <div className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300">
              创建成功：
              <a href={createdUrl} target="_blank" rel="noreferrer" className="ml-1 underline">
                {createdUrl}
              </a>
            </div>
          )}
        </form>
      </Modal>


      {/* 编辑短链 */}
      <EditLinkModal
        link={editing}
        groups={groups}
        onClose={() => setEditing(null)}
        onSaved={() => {
          reloadLinks()
          void loadFilterOptions()
        }}
      />

      {/* 批量导入 */}
      <Modal
        open={importOpen}
        closeDisabled={importing}
        onClose={() => setImportOpen(false)}
        title="批量导入短链"
        footer={
          <>
            <Button variant="outline" disabled={importing} onClick={() => setImportOpen(false)}>
              取消
            </Button>
            <Button onClick={handleImport} loading={importing}>
              开始导入
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-gray-500 dark:text-gray-400">
            每行一条，格式：<code className="rounded bg-gray-100 px-1 dark:bg-gray-800">目标链接,名称,自定义别名</code>
            （名称和别名可省略；别名 1-64 个字符，支持中文、字母、数字、下划线和短横线）
          </p>
          <Textarea
            disabled={importing}
            rows={10}
            placeholder={'https://example.com/1,示例一\nexample.com/2,示例二,mylink'}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            className="font-mono text-xs"
          />
          {importFailures.length > 0 && (
            <div className="max-h-48 overflow-y-auto rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-900/20 dark:text-red-300">
              <p className="mb-1 font-medium">已保留失败行，修改后可重试（最多显示 50 条明细）</p>
              <ul className="space-y-1">
                {importFailures.map((item, index) => (
                  <li key={`${item.target_url}-${index}`} className="break-all">
                    {item.target_url || '（空行）'} — {item.error || '未知原因'}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </Modal>

      <QRCodeModal
        open={!!qrLink}
        onClose={() => setQrLink(null)}
        url={qrLink ? absoluteUrl(qrLink) : ''}
        title={qrLink ? `二维码 · ${qrLink.name || qrLink.short_code}` : '二维码'}
      />

      {tagItems && (
        <Suspense fallback={<LoadingBlock />}>
          <TagDialog items={tagItems} tags={filterOptions.tags} close={() => setTagItems(null)}
            refresh={deletedId => {
              if (deletedId && String(deletedId) === tag) change('tag', '')
              void loadFilterOptions()
              reloadLinks()
            }} />
        </Suspense>
      )}
    </div>
  )
}
