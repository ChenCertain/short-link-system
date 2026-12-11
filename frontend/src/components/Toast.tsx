import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

type ToastTone = 'success' | 'error' | 'info'

interface ToastItem {
  /** 去重键：同一条文案 + 同一个语气只保留一个条目 */
  id: string
  message: string
  tone: ToastTone
}

interface ToastContextValue {
  show: (message: string, tone?: ToastTone) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

const DEDUPE_WINDOW_MS = 3200

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])
  const timersRef = useRef(new Map<string, number>())

  // 卸载时清掉所有计时器，避免对已卸载组件 setState
  useEffect(() => {
    const timers = timersRef.current
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const show = useCallback((message: string, tone: ToastTone = 'info') => {
    const key = `${tone}:${message}`
    // 重复提示不叠加：已有同名条目时保持一条，仅重置它的消失时间
    setItems((prev) =>
      prev.some((item) => item.id === key) ? prev : [...prev, { id: key, message, tone }],
    )
    const existing = timersRef.current.get(key)
    if (existing) window.clearTimeout(existing)
    timersRef.current.set(
      key,
      window.setTimeout(() => {
        timersRef.current.delete(key)
        setItems((prev) => prev.filter((item) => item.id !== key))
      }, DEDUPE_WINDOW_MS),
    )
  }, [])

  const value = useMemo(() => ({ show }), [show])

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/* role=status + aria-live：屏幕阅读器能播报操作结果，而不仅是视觉提示 */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed bottom-5 right-4 left-4 z-[100] flex max-w-full flex-col gap-2 sm:left-auto sm:w-full sm:max-w-sm"
      >
        {items.map((item) => (
          <div
            key={item.id}
            className={cn(
              'pointer-events-auto rounded-lg px-4 py-3 text-sm font-medium shadow-lg ring-1',
              item.tone === 'success' && 'bg-green-600 text-white ring-green-500/30',
              item.tone === 'error' && 'bg-red-600 text-white ring-red-500/30',
              item.tone === 'info' && 'bg-gray-900 text-white ring-gray-700/30',
            )}
          >
            {item.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用')
  return ctx
}