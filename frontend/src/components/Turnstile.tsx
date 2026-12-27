import { useEffect, useRef, useState } from 'react'

interface TurnstileProps {
  siteKey?: string
  onToken: (token: string) => void
  onExpire?: () => void
  resetKey?: number | string
  theme?: 'light' | 'dark' | 'auto'
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
let scriptPromise: Promise<void> | null = null

// 仅在真正需要人机验证时按需加载脚本，避免每次访问都请求第三方资源
function loadTurnstileScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve()
  if (scriptPromise) return scriptPromise

  scriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = SCRIPT_SRC
    script.async = true
    script.defer = true
    script.dataset.turnstile = '1'
    const fail = () => {
      window.clearTimeout(timer)
      script.remove()
      reject(new Error('Turnstile script load failed'))
    }
    const timer = window.setTimeout(fail, 15000)
    script.onload = () => {
      window.clearTimeout(timer)
      if (window.turnstile) resolve()
      else fail()
    }
    script.onerror = fail
    document.head.appendChild(script)
  }).catch((err) => {
    scriptPromise = null
    throw err
  })

  return scriptPromise
}

export function Turnstile({ siteKey, onToken, onExpire, resetKey, theme = 'auto' }: TurnstileProps) {
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!siteKey) return
    let cancelled = false
    setFailed(false)
    const fail = () => {
      if (cancelled) return
      onToken('')
      setFailed(true)
    }

    const render = () => {
      if (cancelled || !containerRef.current || !window.turnstile) return
      // 清理旧 widget
      if (widgetIdRef.current) {
        try {
          window.turnstile.remove(widgetIdRef.current)
        } catch {
          // ignore
        }
        widgetIdRef.current = null
      }
      containerRef.current.innerHTML = ''
      try {
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          theme,
          language: 'zh-cn',
          callback: (token: string) => {
            if (cancelled) return
            setFailed(false)
            onToken(token)
          },
          'expired-callback': () => {
            onToken('')
            onExpire?.()
          },
          'error-callback': fail,
        })
      } catch (err) {
        fail()
        console.error('Turnstile render failed', err)
      }
    }

    loadTurnstileScript()
      .then(render)
      .catch(fail)

    return () => {
      cancelled = true
      if (widgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetIdRef.current)
        } catch {
          // ignore
        }
        widgetIdRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteKey, resetKey, theme, attempt])

  if (!siteKey) return null

  return (
    <div className="min-h-[65px]">
      <div ref={containerRef} className="flex justify-center" />
      {failed && (
        <div role="alert" className="text-center text-sm text-red-600 dark:text-red-400">
          人机验证加载失败
          <button type="button" className="ml-3 underline" onClick={() => setAttempt((n) => n + 1)}>重试</button>
        </div>
      )}
    </div>
  )
}
