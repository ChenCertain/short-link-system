-- 令牌吊销与邮箱验证码绑定
--
-- 1) users.token_version：改口令 / 管理员重置口令后自增，已签发的旧 JWT 在下一次请求
--    即被 authMiddleware 拒绝（审计 C-3）。未执行本迁移时令牌版本校验自动降级为不校验。
-- 2) verification_codes.user_id：验证码绑定发起申请的账号。换绑邮箱只接受「本账号发起」的
--    验证码，他人邮箱收到的验证码无法用于换绑（审计 groups.md C5）。
-- 3) verification_codes.attempts：单个验证码的错误尝试次数，达到 5 次即自动作废。

ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;

ALTER TABLE verification_codes ADD COLUMN user_id INTEGER;

ALTER TABLE verification_codes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

-- 换绑邮箱校验时按 (user_id, email, purpose) 查最新验证码
CREATE INDEX IF NOT EXISTS idx_verification_codes_user_id ON verification_codes(user_id);