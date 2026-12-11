import { useEffect, useState } from 'react'

/**
 * 输入防抖：搜索框逐字上屏时先攒一攒，等用户停止输入（默认 300ms）再发请求。
 * 列表页搜索、成员候选搜索共用，避免「每敲一个字符一次请求 + 整表闪白」。
 */
export function useDebouncedValue<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay)
    return () => window.clearTimeout(timer)
  }, [value, delay])

  return debounced
}