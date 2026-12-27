import { useState } from 'react'
import { Check, Pencil, Plus, Trash2 } from 'lucide-react'
import { Button, Input, Modal, ErrorText } from '@/components/ui'
import { linksApi } from '@/lib/api'
import type { LinkTag, ShortLink } from '@/lib/types'
import { cn } from '@/lib/utils'
import { tagColors } from '@/lib/linkLibrary'

interface Props {
  tags: LinkTag[]
  items: ShortLink[]
  close: () => void
  refresh: (deletedId?: number) => void
}

export default function TagDialog({ tags, items, close, refresh }: Props) {
  const [editing, setEditing] = useState<number>()
  const [name, setName] = useState('')
  const [color, setColor] = useState<LinkTag['color']>('blue')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [removing, setRemoving] = useState<number>()
  const [assigned, setAssigned] = useState(() => new Map(tags.map(tag =>
    [tag.id, items.filter(item => item.tag_ids?.includes(tag.id)).length] as const)))
  const ids = items.map(item => item.id)

  async function run(task: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    try {
      await task()
    } catch (error) {
      setMessage((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function reset() {
    setEditing(undefined)
    setRemoving(undefined)
    setColor('blue')
    setName('')
  }

  async function assign(id: number, value: boolean) {
    await linksApi.batch(ids, 'tag', { value, tagId: id })
    setAssigned(prev => new Map(prev).set(id, value ? ids.length : 0))
  }

  return (
    <Modal open onClose={close} closeDisabled={busy} title={ids.length ? '设置标签 · ' + ids.length + ' 条短链' : '管理标签'}
      footer={<Button disabled={busy} onClick={close}>完成</Button>}>
      <fieldset disabled={busy} className="min-w-0 space-y-4 text-sm">
        <p className="text-xs text-gray-500 dark:text-gray-400">
          仅自己可见，修改自动保存。{ids.length > 0 && '点击标签添加或移除，部分选中时点击可全部添加。'}
        </p>
        {tags.length > 0 && <div className="max-h-56 divide-y overflow-y-auto dark:divide-gray-800">
          {tags.map(tag => {
            const count = assigned.get(tag.id) ?? 0
            const checked = !!ids.length && count === ids.length
            return <div key={tag.id} className="flex min-h-11 items-center gap-2 py-1">
              <button disabled={!ids.length} aria-pressed={checked} className="flex min-w-0 flex-1 items-center gap-2 text-left"
                onClick={() => run(async () => { await assign(tag.id, !checked); refresh() })}>
                {ids.length > 0 && <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center rounded border',
                  count && 'border-brand-600 bg-brand-600 text-white')}>
                  {checked ? <Check className="h-3 w-3" /> : count ? '−' : null}
                </span>}
                <span className={cn('truncate rounded-md px-2 py-1 text-xs', tagColors[tag.color].badge)}>{tag.name}</span>
              </button>
              {removing === tag.id ? <>
                <Button variant="ghost" size="sm" onClick={() => setRemoving(undefined)}>取消</Button>
                <Button size="sm" variant="danger" onClick={() => run(async () => {
                  await linksApi.deleteTag(tag.id)
                  reset()
                  refresh(tag.id)
                })}>确认删除标签</Button>
              </> : <>
                <Button variant="ghost" size="sm" aria-label={'编辑标签 ' + tag.name} onClick={() => {
                  setRemoving(undefined)
                  setName(tag.name)
                  setColor(tag.color)
                  setEditing(tag.id)
                }}><Pencil className="h-4 w-4" /></Button>
                <Button variant="ghost" size="sm" aria-label={'删除标签 ' + tag.name} onClick={() => setRemoving(tag.id)}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </>}
            </div>
          })}
        </div>}
        {removing && <p className="text-xs text-red-500">删除标签将移除它与所有短链的关联，短链本身会保留。</p>}
        <form className="space-y-3 border-t pt-4 dark:border-gray-800" onSubmit={event => {
          event.preventDefault()
          if (!name.trim() || busy) return
          void run(async () => {
            const { tag } = await linksApi.saveTag({ name: name.trim(), color }, editing)
            const add = ids.length && !editing
            reset()
            try {
              if (add) await assign(tag.id, true)
            } finally {
              refresh()
            }
          })
        }}>
          <Input aria-label="标签名称" placeholder="输入标签名称" maxLength={24} value={name} onChange={e => setName(e.target.value)} />
          <div className="flex flex-wrap items-center gap-2">
            {(Object.keys(tagColors) as LinkTag['color'][]).map(key =>
              <button type="button" key={key} aria-pressed={key === color} aria-label={tagColors[key].label}
                className={cn('flex h-7 w-7 items-center justify-center rounded-full text-white', tagColors[key].dot)}
                onClick={() => setColor(key)}>{key === color && <Check className="h-4 w-4" />}</button>)}
          </div>
          <div className="flex justify-end gap-2">
            {editing && <Button type="button" variant="outline" size="sm" onClick={reset}>取消编辑</Button>}
            <Button type="submit" disabled={!name.trim()} size="sm">
              {!editing && <Plus className="h-4 w-4" />}{editing ? '保存修改' : ids.length ? '创建并添加' : '创建标签'}
            </Button>
          </div>
        </form>
        {message && <ErrorText>{message}</ErrorText>}
      </fieldset>
    </Modal>
  )
}
