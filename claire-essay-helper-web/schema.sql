-- ============================================================
-- For Claire · 账号系统建表脚本
-- 用法：
--   npx wrangler d1 execute for-claire --remote --file=schema.sql
--   npx wrangler d1 execute for-claire --local  --file=schema.sql   # 本地调试
-- ============================================================

-- 用户
CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  username       TEXT NOT NULL UNIQUE,          -- 原样显示
  username_lc    TEXT NOT NULL UNIQUE,          -- 小写，用于唯一性判断
  nickname       TEXT,
  email          TEXT NOT NULL UNIQUE,          -- 原样显示
  email_lc       TEXT NOT NULL UNIQUE,          -- 小写，用于唯一性判断
  email_verified INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending | active | disabled
  role           TEXT NOT NULL DEFAULT 'user',    -- user | admin（admin 能进 /admin 看账号数据）
  pass_hash      TEXT NOT NULL,
  pass_salt      TEXT NOT NULL,
  pass_iter      INTEGER NOT NULL,              -- 记录轮数，将来提高强度不会让旧密码失效
  invite_code    TEXT,                          -- 注册时用的邀请码，验证邮箱成功后才计一次使用
  created_at     TEXT NOT NULL,
  last_login_at  TEXT
);

-- 会话（只存 token 的 SHA-256，泄库也无法冒充登录）
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ua         TEXT,
  ip_hash    TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 邮箱验证码 / 重置码
CREATE TABLE IF NOT EXISTS email_codes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  purpose    TEXT NOT NULL,                     -- verify | reset
  code_hash  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  tries      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_codes_user ON email_codes(user_id, purpose);

-- 邀请码
CREATE TABLE IF NOT EXISTS invites (
  code       TEXT PRIMARY KEY,
  note       TEXT,
  max_uses   INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL
);

-- 登录/注册限流
CREATE TABLE IF NOT EXISTS auth_attempts (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL DEFAULT 0,
  first_at     TEXT NOT NULL,
  locked_until TEXT
);

-- 草稿（登录后跨设备）
CREATE TABLE IF NOT EXISTS drafts (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  title      TEXT,
  body       TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drafts_user ON drafts(user_id, updated_at);

-- 收藏
CREATE TABLE IF NOT EXISTS favorites (
  user_id    TEXT NOT NULL,
  tpl_id     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, tpl_id)
);

-- AI 打磨历史
CREATE TABLE IF NOT EXISTS chats (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  feature    TEXT NOT NULL,                     -- essay | check | template | ppt | mindmap
  question   TEXT,
  answer     TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chats_user ON chats(user_id, created_at);

-- 自由键值（收藏的整套模板、界面偏好等整块 JSON）
CREATE TABLE IF NOT EXISTS user_kv (
  user_id    TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);

-- 未配置邮件服务时的兜底信箱（本地调试/管理员查看）
CREATE TABLE IF NOT EXISTS outbox (
  id         TEXT PRIMARY KEY,
  to_addr    TEXT NOT NULL,
  subject    TEXT,
  body       TEXT,
  created_at TEXT NOT NULL,
  delivered  INTEGER NOT NULL DEFAULT 0
);
