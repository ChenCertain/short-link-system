import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ApiError, AUTH_EXPIRED_EVENT, authApi, clearToken, getToken, setToken } from '@/lib/api'
import type { AuthUser } from '@/lib/types'

interface AuthContextValue {
  user: AuthUser | null
  loading: boolean
  /**
   * 登录成功后写入令牌并立刻拉取 /api/auth/me。
   * 登录接口返回的 user 不含 permissions / managed_group_ids，
   * 若直接使用会导致「短链审核 / 用户管理 / 操作审计」菜单在某次刷新前不可见。
   */
  login: (token: string, fallbackUser?: AuthUser) => Promise<void>
  logout: () => void
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    const token = getToken()
    if (!token) {
      setUser(null)
      setLoading(false)
      return
    }
    try {
      const { user: me } = await authApi.me()
      if (getToken() === token) setUser(me)
    } catch (err) {
      // 只有「登录态确实失效」才清令牌；网络抖动 / 5xx 时保留令牌，
      // 否则一次后端抖动就会把用户直接踢下线。
      if (getToken() === token && err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        clearToken()
        setUser(null)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    const handler = () => setUser(null)
    window.addEventListener(AUTH_EXPIRED_EVENT, handler)
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, handler)
  }, [])

  const login = useCallback(
    async (token: string, fallbackUser?: AuthUser) => {
      setToken(token)
      // 先用登录接口返回的 user 兜底，保证即使 /me 暂时失败也能进入控制台
      if (fallbackUser) setUser(fallbackUser)
      setLoading(true)
      // 关键：await 拉取 /api/auth/me，把 permissions / managed_group_ids 回填后再让页面跳转，
      // 否则「短链审核 / 用户管理 / 操作审计」菜单要等用户手动刷新一次才出现。
      await refresh()
    },
    [refresh],
  )

  const logout = useCallback(() => {
    clearToken()
    setUser(null)
  }, [])

  const value = useMemo(
    () => ({ user, loading, login, logout, refresh }),
    [user, loading, login, logout, refresh],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用')
  return ctx
}
