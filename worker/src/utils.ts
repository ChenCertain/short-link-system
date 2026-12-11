// 工具函数

// Base62 字符集
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// 生成随机短码
export function generateShortCode(length: number = 6): string {
  let result = '';
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);
  for (let i = 0; i < length; i++) {
    result += BASE62[randomValues[i] % 62];
  }
  return result;
}

// 自定义别名（短码）长度上限
const ALIAS_MAX_LENGTH = 64;

/**
 * 规范化主机名：去协议、去路径、去端口、去结尾点，统一小写。
 * 结尾点（`s.a.com.` 是 FQDN 的合法写法，浏览器地址栏不显示）必须去掉，
 * 否则 `s.a.com.` 会被当成「未登记域名」而落到 domain_id IS NULL 的短链桶（审计 links.md H-2）。
 */
export function normalizeHost(value: string): string {
  return (value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

/** HTML 转义（用于拼接跳转页与邮件模板） */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 别名允许：中文/字母/数字/下划线/短横线（不含 . / ? # 等会破坏路由的字符）
const ALIAS_PATTERN = /^[\p{L}\p{N}_-]+$/u;

// 系统保留路径：这些短码会被静态资源或前端路由占用，创建后无法正常跳转
export const RESERVED_CODES = new Set(['login', 'init', 'dashboard', 'api', 'assets', 'cdn-cgi']);

/** 校验自定义别名，通过返回 null，否则返回错误提示 */
export function validateAlias(alias: string): string | null {
  const value = alias.trim();
  if (!value) return '自定义别名不能为空';
  if (value.length > ALIAS_MAX_LENGTH) return `自定义别名最长 ${ALIAS_MAX_LENGTH} 个字符`;
  if (!ALIAS_PATTERN.test(value)) return '自定义别名只能包含中文、字母、数字、下划线和短横线';
  if (RESERVED_CODES.has(value.toLowerCase())) return '该别名是系统保留路径，请更换';
  return null;
}

// 生成随机验证码（6位数字）
export function generateVerifyCode(): string {
  const values = new Uint8Array(6);
  crypto.getRandomValues(values);
  return Array.from(values, (v) => (v % 10).toString()).join('');
}

// 简单的密码哈希（使用 Web Crypto SHA-256 + salt）
// 注意：Workers 环境不支持 bcrypt，使用 PBKDF2 替代
export async function hashPassword(password: string, salt?: string): Promise<string> {
  const saltBytes = salt
    ? hexToBytes(salt)
    : crypto.getRandomValues(new Uint8Array(16));
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 100000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  const saltHex = bytesToHex(saltBytes);
  const hashHex = bytesToHex(new Uint8Array(derivedBits));
  return `pbkdf2$100000$${saltHex}$${hashHex}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const salt = parts[2];
  const expectedHash = parts[3];
  const computedHash = await hashPassword(password, salt);
  const computedParts = computedHash.split('$');
  const computedHashValue = computedParts[3];
  return timingSafeEqual(expectedHash, computedHashValue);
}

/**
 * 口令强度校验：通过返回 null，否则返回给用户看的错误提示。
 * 审计 C-6：只校验长度会让 `12345678` / `password` 这类口令通过，
 * 配合「在线口令猜测」入口等于没有门槛，因此补上字符类别与常见弱口令检查。
 * 最小长度沿用既有 8 位（前端文案一致），不引入破坏性变更。
 */
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;
const WEAK_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', '11111111', '00000000', '88888888',
  'password', 'password1', 'password123', 'passw0rd', 'p@ssword', 'qwertyui',
  'qwerty123', 'abc12345', 'abcd1234', 'a1234567', 'admin123', 'administrator',
  'iloveyou', 'letmein1', 'welcome1', 'changeme', 'test1234', 'guest1234',
  'woaini1314', '5201314520', 'asdfghjk', 'zxcvbnm1', '1qaz2wsx', '1q2w3e4r',
]);

export function validatePasswordStrength(password: string, email?: string): string | null {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH) {
    return `密码长度至少 ${PASSWORD_MIN_LENGTH} 位`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `密码最长 ${PASSWORD_MAX_LENGTH} 位`;
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSymbol = /[^a-zA-Z0-9]/.test(password);
  // 纯数字 / 纯字母 / 纯符号都太容易被字典命中，要求至少两类字符
  if ([hasLetter, hasDigit, hasSymbol].filter(Boolean).length < 2) {
    return '密码需同时包含字母、数字或符号中的至少两类';
  }
  // 单字符重复（aaaaaaaa / 11111111）
  if (/^(.)\1+$/.test(password)) {
    return '密码不能是同一个字符的重复';
  }
  if (WEAK_PASSWORDS.has(password.toLowerCase())) {
    return '密码过于常见，请更换更复杂的密码';
  }
  // 与邮箱前缀相同或仅在其后追加年份/序号（zhangsan@corp.com → zhangsan / zhangsan1 / zhangsan2024）
  const localPart = (email || '').split('@')[0].trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (localPart.length >= 4) {
    const core = password.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (core === localPart || (core.startsWith(localPart) && core.length - localPart.length <= 4)) {
      return '密码不能与邮箱前缀相同';
    }
  }
  return null;
}

// IP 脱敏哈希
export async function hashIP(ip: string, salt: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(ip + salt);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(hashBuffer)).slice(0, 16);
}

// JWT 密钥校验：缺失或仍为模板占位符时直接拒绝，避免空密钥参与签名导致令牌可伪造
export function assertJwtSecret(secret: string | undefined): string {
  const value = (secret || '').trim();
  if (value === '' || /^REPLACE_WITH/i.test(value)) {
    throw new Error('JWT_SECRET 未配置或仍为占位符，已拒绝签发/校验令牌');
  }
  return value;
}

// 目标链接协议白名单：仅允许 http/https，阻止 javascript:、data: 等危险协议
export function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

// JWT 签发（HMAC-SHA256）
export async function signJWT(payload: Omit<JWTPayload, 'iat' | 'exp'> & { exp?: number }, secret: string): Promise<string> {
  const signingSecret = assertJwtSecret(secret);
  const iat = Math.floor(Date.now() / 1000);
  const exp = payload.exp ?? iat + 7 * 24 * 3600; // 默认7天
  const fullPayload: JWTPayload = { ...payload, iat, exp };

  const encoder = new TextEncoder();
  const header = base64urlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64urlEncode(JSON.stringify(fullPayload));

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(signingSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(`${header}.${body}`));
  const sig = base64urlEncode(String.fromCharCode(...new Uint8Array(signature)));
  return `${header}.${body}.${sig}`;
}

// JWT 验证
export async function verifyJWT(token: string, secret: string): Promise<JWTPayload | null> {
  let verifyingSecret: string;
  try {
    verifyingSecret = assertJwtSecret(secret);
  } catch {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(verifyingSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    // 令牌格式非法（非 base64 / 非 JSON）时按无效令牌处理，不能抛异常变成 500
    const sigBytes = base64urlToBytes(parts[2]);
    const valid = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(`${parts[0]}.${parts[1]}`));
    if (!valid) return null;

    const payload = JSON.parse(base64urlDecode(parts[1])) as Partial<JWTPayload> | null;
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.user_id !== 'number' || typeof payload.exp !== 'number') return null;
    if (payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload as JWTPayload;
  } catch {
    return null;
  }
}

// Base64URL 编解码
function base64urlEncode(str: string): string {
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(str: string): string {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return atob(s);
}

function base64urlToBytes(str: string): ArrayBuffer {
  const decoded = base64urlDecode(str);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes.buffer;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

// 类型导入
import type { JWTPayload } from './types';

// JSON 响应辅助
export function jsonResponse(data: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * 解析分页 / 数量参数：非数字（如 ?pageSize=abc）回退默认值，并夹在 [min, max]。
 * 直接 bind NaN 会让 D1 抛错返回 500。
 */
export function parseIntClamped(
  raw: string | null | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

// 审计详情中不应落库的敏感字段（密码 / 验证码 / 令牌）
const SENSITIVE_DETAIL_KEY = /^(password|old_password|new_password|password_hash|verify_code|turnstile_token|token|secret)$/i;

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[省略]';
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = SENSITIVE_DETAIL_KEY.test(key) ? '[已脱敏]' : redactValue(item, depth + 1);
    }
    return result;
  }
  return value;
}

/**
 * 审计详情脱敏：JSON 对象中的密码 / 验证码等字段替换为占位符，
 * 避免「修改密码」「修改短链访问密码」把明文写进审计日志。
 */
export function redactAuditDetail(detail: string | null | undefined): string | null {
  if (!detail) return detail ?? null;
  const trimmed = detail.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return detail;
  try {
    return JSON.stringify(redactValue(JSON.parse(trimmed)));
  } catch {
    return detail;
  }
}

// ========== 邮箱验证码（迁移 0012：user_id 绑定 + attempts 次数）==========
// 迁移 0012 未执行时全部降级为原行为（只按邮箱匹配、不记次数），与其余迁移的兼容策略一致。

export interface VerificationCodeRecord {
  id: number;
  code: string;
  attempts: number;
}

const NO_SUCH_COLUMN = /no such column/i;

/**
 * 写入验证码。`userId` 为申请该验证码的账号；`null` 表示不绑定账号
 * （仅首次初始化 `/init` 使用：此时系统里还没有任何用户）。
 */
export async function insertVerificationCode(
  db: D1Database,
  params: { email: string; code: string; purpose: string; expiresAt: number; userId?: number | null },
): Promise<void> {
  const { email, code, purpose, expiresAt, userId } = params;
  try {
    await db
      .prepare(
        'INSERT INTO verification_codes (email, code, purpose, expires_at, user_id) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(email, code, purpose, expiresAt, userId ?? null)
      .run();
  } catch (err) {
    if (!NO_SUCH_COLUMN.test(String(err))) throw err;
    await db
      .prepare('INSERT INTO verification_codes (email, code, purpose, expires_at) VALUES (?, ?, ?, ?)')
      .bind(email, code, purpose, expiresAt)
      .run();
  }
}

/**
 * 取该邮箱该用途下最新一条未使用、未过期的验证码。
 * 传入 `userId` 时只接受绑定到该账号的验证码——他人邮箱收到的验证码不能拿来换绑
 * 自己的邮箱（审计 groups.md C5）。`userId` 为 null 时只匹配未绑定账号的验证码。
 */
export async function findVerificationCode(
  db: D1Database,
  params: { email: string; purpose: string; userId?: number | null },
): Promise<VerificationCodeRecord | null> {
  const { email, purpose, userId } = params;
  const now = Math.floor(Date.now() / 1000);
  const base = 'FROM verification_codes WHERE email = ? AND purpose = ? AND used = 0 AND expires_at > ?';
  const order = 'ORDER BY created_at DESC LIMIT 1';

  const withBinding = `SELECT id, code, attempts ${base} AND ${userId === null || userId === undefined ? 'user_id IS NULL' : 'user_id = ?'} ${order}`;
  const bindingArgs: (string | number)[] =
    userId === null || userId === undefined ? [email, purpose, now] : [email, purpose, now, userId];
  try {
    return await db.prepare(withBinding).bind(...bindingArgs).first<VerificationCodeRecord>();
  } catch (err) {
    if (!NO_SUCH_COLUMN.test(String(err))) throw err;
  }

  // 降级 1：迁移 0012 未执行（无 user_id 列），仍可读 attempts
  const plain = `SELECT id, code, attempts ${base} ${order}`;
  try {
    return await db.prepare(plain).bind(email, purpose, now).first<VerificationCodeRecord>();
  } catch (err) {
    if (!NO_SUCH_COLUMN.test(String(err))) throw err;
  }

  // 降级 2：0012 之前的老库，两列都没有
  return db
    .prepare(`SELECT id, code, 0 AS attempts ${base} ${order}`)
    .bind(email, purpose, now)
    .first<VerificationCodeRecord>();
}

/** 原子消费验证码：并发提交同一个码时只有一次返回 true */
export async function consumeVerificationCode(db: D1Database, id: number): Promise<boolean> {
  const result = await db
    .prepare('UPDATE verification_codes SET used = 1 WHERE id = ? AND used = 0')
    .bind(id)
    .run();
  return Number(result.meta.changes || 0) > 0;
}

/**
 * 验证码校验失败：尝试次数 +1，达到上限（默认 5 次）即把该验证码标记为已使用。
 * 审计 groups.md C5：没有次数上限时 6 位码可在 10 分钟内被反复试。
 */
export async function recordVerificationFailure(
  db: D1Database,
  id: number,
  maxAttempts: number = 5,
): Promise<void> {
  try {
    await db
      .prepare(
        'UPDATE verification_codes SET attempts = attempts + 1, used = CASE WHEN attempts + 1 >= ? THEN 1 ELSE used END WHERE id = ?',
      )
      .bind(maxAttempts, id)
      .run();
  } catch (err) {
    // 迁移 0012 未执行时降级：仅靠 IP 维度限流兜底
    if (!NO_SUCH_COLUMN.test(String(err))) throw err;
  }
}

// ========== 令牌吊销 ==========

/**
 * 令牌版本 +1：改口令 / 管理员重置口令后调用，旧 JWT 在下一次请求即被 authMiddleware 拒绝
 * （审计 C-3）。迁移 0012 未执行时列不存在，降级为「旧令牌仍在有效期内可用」。
 */
export async function bumpTokenVersion(db: D1Database, userId: number): Promise<void> {
  try {
    await db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').bind(userId).run();
  } catch (err) {
    if (!NO_SUCH_COLUMN.test(String(err))) throw err;
  }
}

// 获取请求 IP
export function getRequestIP(request: Request): string {
  const cf = (request as Request & { cf?: { ip?: string } }).cf;
  return cf?.ip || request.headers.get('CF-Connecting-IP') || request.headers.get('X-Real-IP') || '0.0.0.0';
}

// 常用国家 / 地区中文名（未收录的国家直接显示两位代码）
const COUNTRY_NAMES: Record<string, string> = {
  CN: '中国', HK: '中国香港', TW: '中国台湾', MO: '中国澳门',
  JP: '日本', KR: '韩国', SG: '新加坡', MY: '马来西亚', TH: '泰国',
  VN: '越南', PH: '菲律宾', ID: '印度尼西亚', IN: '印度', PK: '巴基斯坦',
  US: '美国', CA: '加拿大', BR: '巴西', MX: '墨西哥', AR: '阿根廷',
  GB: '英国', DE: '德国', FR: '法国', NL: '荷兰', BE: '比利时',
  CH: '瑞士', SE: '瑞典', NO: '挪威', DK: '丹麦', FI: '芬兰',
  PL: '波兰', ES: '西班牙', IT: '意大利', PT: '葡萄牙', IE: '爱尔兰',
  AT: '奥地利', CZ: '捷克', GR: '希腊', RU: '俄罗斯', UA: '乌克兰',
  TR: '土耳其', IL: '以色列', AE: '阿联酋', SA: '沙特阿拉伯', EG: '埃及',
  ZA: '南非', NG: '尼日利亚', KE: '肯尼亚', AU: '澳大利亚', NZ: '新西兰',
};

// 解析请求来源地理位置（依赖 Cloudflare 边缘节点提供的 cf 对象，本地 / 非 CF 环境返回 null）
export function getRequestLocation(request: Request): string | null {
  const cf = (request as Request & {
    cf?: { country?: string; region?: string; city?: string };
  }).cf;
  if (!cf) return null;
  const parts: string[] = [];
  if (cf.country) parts.push(COUNTRY_NAMES[cf.country] || cf.country);
  if (cf.region && cf.region !== cf.country) parts.push(cf.region);
  if (cf.city) parts.push(cf.city);
  return parts.length ? parts.join(' ') : null;
}

// ========== 北京时间（UTC+8）==========
// 系统统一按北京时间展示与统计，避免服务器 / 浏览器时区不同导致日期错位
export const BEIJING_OFFSET = 8 * 3600;

/** 北京时间「今天」的起点（Unix 秒） */
export function beijingDayStart(reference: number = Math.floor(Date.now() / 1000)): number {
  return reference - ((reference + BEIJING_OFFSET) % 86400);
}

/** 把 Unix 秒格式化为北京时间的 YYYY-MM-DD */
export function beijingDateKey(timestamp: number): string {
  return new Date((timestamp + BEIJING_OFFSET) * 1000).toISOString().slice(0, 10);
}
