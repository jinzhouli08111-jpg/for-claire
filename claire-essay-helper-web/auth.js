/* ============================================================
   For Claire · 账号系统（邀请码 + 邮箱验证 + 会话）
   这段代码由 build.js 原样拼接到 worker.js 末尾，不要写 export。
   依赖：D1 绑定 env.DB；邮件优先 env.EMAIL（云flare绑定），
        其次 env.RESEND_API_KEY，都没有就落到 outbox 表兜底。
   ============================================================ */

const AUTH_CONF = {
  ITER: 60000,            // PBKDF2 轮数：免费版 Worker 单请求 CPU 有限，靠锁定次数兜底
  SESSION_DAYS: 30,
  CODE_TTL_MIN: 15,
  MAX_ATTEMPTS: 5,
  LOCK_MIN: 15,
  RESEND_SEC: 60,
  NAME_MAX: 24,
  NICK_MAX: 24,
};

const TE = new TextEncoder();

// —— 小工具 ——
function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// URL-safe base64 还原成字节：atob 只认标准字母表，得先换回来再补 '='
function b64uToBytes(s) {
  let t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hexOf(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

async function sha256hex(text) {
  const d = await crypto.subtle.digest('SHA-256', TE.encode(String(text)));
  return hexOf(d);
}

function randomToken(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return b64url(a);
}

function randomCode() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, '0');
}

function uid(prefix) {
  return (prefix || 'u') + '_' + Date.now().toString(36) + randomToken(6).replace(/[-_]/g, 'x');
}

async function hashPassword(password, saltB64, iter) {
  const salt = b64uToBytes(saltB64);
  const key = await crypto.subtle.importKey('raw', TE.encode(String(password)), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt, iterations: iter },
    key,
    256
  );
  return b64url(new Uint8Array(bits));
}

function safeEqual(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length) return false;
  let r = 0;
  for (let i = 0; i < x.length; i++) r |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return r === 0;
}

function jsonOut(obj, status, extra) {
  const headers = Object.assign(
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    extra || {}
  );
  return new Response(JSON.stringify(obj), { status: status || 200, headers: headers });
}

function fail(status, message) {
  return jsonOut({ ok: false, error: message }, status);
}

function nowISO() {
  return new Date().toISOString();
}

function isEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || ''));
}

function isName(s) {
  return /^[a-zA-Z0-9_\u4e00-\u9fa5-]{2,24}$/.test(String(s || ''));
}

// —— Cookie ——
function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  const parts = raw.split(';');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (p.indexOf(name + '=') === 0) return decodeURIComponent(p.slice(name.length + 1));
  }
  return '';
}

function sessionCookie(token, maxAgeSec, secure) {
  let c = 'sid=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec;
  if (secure) c += '; Secure';
  return c;
}

function clearCookie(secure) {
  let c = 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
  if (secure) c += '; Secure';
  return c;
}

function isSecureReq(request, url) {
  const proto = request.headers.get('X-Forwarded-Proto') || '';
  if (proto === 'https') return true;
  return url.protocol === 'https:';
}

// —— 限流 ——
async function lockState(env, key) {
  const row = await env.DB.prepare('SELECT count, first_at, locked_until FROM auth_attempts WHERE key = ?').bind(key).first();
  if (!row) return { locked: false, fails: 0 };
  if (row.locked_until) {
    const t = Date.parse(row.locked_until);
    if (t && t > Date.now()) return { locked: true, until: row.locked_until, fails: row.count };
    return { locked: false, fails: 0 };
  }
  return { locked: false, fails: row.count || 0 };
}

async function bumpFail(env, key) {
  const row = await env.DB.prepare('SELECT count FROM auth_attempts WHERE key = ?').bind(key).first();
  const count = (row && row.count ? row.count : 0) + 1;
  let lockedUntil = null;
  if (count >= AUTH_CONF.MAX_ATTEMPTS) {
    lockedUntil = new Date(Date.now() + AUTH_CONF.LOCK_MIN * 60000).toISOString();
  }
  await env.DB.prepare(
    'INSERT INTO auth_attempts (key, count, first_at, locked_until) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until'
  ).bind(key, count, nowISO(), lockedUntil).run();
  return { count: count, lockedUntil: lockedUntil };
}

async function clearFails(env, key) {
  await env.DB.prepare('DELETE FROM auth_attempts WHERE key = ?').bind(key).run();
}

// —— 邮件 ——
async function sendMail(env, to, subject, text, html) {
  // 1) Cloudflare Email Routing 绑定
  if (env.EMAIL && typeof env.EMAIL.send === 'function') {
    try {
      await env.EMAIL.send({
        to: to,
        from: { name: 'For Claire', address: env.MAIL_FROM || 'no-reply@ljz-love-claire.asia' },
        subject: subject,
        text: text,
        html: html,
      });
      return 'email';
    } catch (e) {
      // 落到下一级
    }
  }
  // 2) Resend（免费 100 封/天）
  if (env.RESEND_API_KEY) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + env.RESEND_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.MAIL_FROM || 'For Claire <no-reply@ljz-love-claire.asia>',
          to: [to],
          subject: subject,
          text: text,
          html: html,
        }),
      });
      if (r.ok) return 'resend';
    } catch (e) {
      // 落到下一级
    }
  }
  // 3) 兜底：写进 outbox 表，本地调试用 wrangler d1 execute 就能看到
  await env.DB.prepare(
    'INSERT INTO outbox (id, to_addr, subject, body, created_at, delivered) VALUES (?, ?, ?, ?, ?, 0)'
  ).bind(uid('m'), to, subject, text + '\n\n---HTML---\n' + html, nowISO()).run();
  return 'outbox';
}

function codeMail(kind, code, nickname) {
  const who = nickname || '同学';
  const title = kind === 'reset' ? '重设密码' : '验证邮箱';
  const lead =
    kind === 'reset'
      ? who + '，你好。有人（希望是你本人）申请给这个邮箱重设 For Claire 的密码，验证码是：'
      : who + '，你好。欢迎来到 For Claire，最后一步，把下面的验证码填回去就开通了：';
  const tail =
    kind === 'reset'
      ? '验证码 ' + AUTH_CONF.CODE_TTL_MIN + ' 分钟内有效。不是你本人操作的，忽略这封邮件就行，账号不会被改动。'
      : '验证码 ' + AUTH_CONF.CODE_TTL_MIN + ' 分钟内有效。没注册过就不用管它。';
  const text = lead + '\n\n' + code + '\n\n' + tail + '\n\n—— For Claire 学习小站';
  const html =
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:520px;margin:0 auto;padding:28px;color:#1f2a23">' +
    '<h2 style="margin:0 0 16px;font-size:20px;color:#15803d">' + title + '</h2>' +
    '<p style="margin:0 0 20px;line-height:1.7;color:#4a5a50">' + lead + '</p>' +
    '<div style="font-size:32px;letter-spacing:8px;font-weight:700;color:#15803d;background:#f0faf3;border:1px solid #d7f0e1;border-radius:12px;padding:18px;text-align:center">' + code + '</div>' +
    '<p style="margin:20px 0 0;font-size:13px;line-height:1.7;color:#6b7a70">' + tail + '</p>' +
    '<p style="margin:24px 0 0;font-size:12px;color:#9aa8a0">For Claire 学习小站</p>' +
    '</div>';
  return { subject: '【For Claire】' + title + '：' + code, text: text, html: html };
}

// —— 会话 ——
async function createSession(env, request, userId) {
  const token = randomToken(32);
  const tokenHash = await sha256hex(token);
  const exp = new Date(Date.now() + AUTH_CONF.SESSION_DAYS * 86400000).toISOString();
  const ua = (request.headers.get('User-Agent') || '').slice(0, 200);
  const ip = request.headers.get('CF-Connecting-IP') || '';
  const ipHash = ip ? (await sha256hex(ip)).slice(0, 16) : '';
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ua, ip_hash) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(tokenHash, userId, nowISO(), exp, ua, ipHash).run();
  return token;
}

async function currentUser(request, env) {
  const token = readCookie(request, 'sid');
  if (!token) return null;
  const tokenHash = await sha256hex(token);
  const row = await env.DB.prepare(
    'SELECT s.expires_at AS exp, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
  ).bind(tokenHash).first();
  if (!row) return null;
  if (Date.parse(row.exp) < Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  return row;
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    nickname: u.nickname || u.username,
    email: u.email,
    emailVerified: !!u.email_verified,
    status: u.status,
    role: u.role === 'admin' ? 'admin' : 'user',
    createdAt: u.created_at,
  };
}

// —— 验证码 ——
async function issueCode(env, user, purpose) {
  const code = randomCode();
  const codeHash = await sha256hex(code + ':' + user.id);
  const exp = new Date(Date.now() + AUTH_CONF.CODE_TTL_MIN * 60000).toISOString();
  await env.DB.prepare('DELETE FROM email_codes WHERE user_id = ? AND purpose = ?').bind(user.id, purpose).run();
  await env.DB.prepare(
    'INSERT INTO email_codes (id, user_id, purpose, code_hash, expires_at, tries, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)'
  ).bind(uid('c'), user.id, purpose, codeHash, exp, nowISO()).run();
  const mail = codeMail(purpose, code, user.nickname || user.username);
  await sendMail(env, user.email, mail.subject, mail.text, mail.html);
  return code;
}

async function consumeCode(env, user, purpose, code) {
  const row = await env.DB.prepare(
    'SELECT id, code_hash, expires_at, tries FROM email_codes WHERE user_id = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1'
  ).bind(user.id, purpose).first();
  if (!row) return { ok: false, error: '验证码已经失效，重新发一封吧' };
  if (Date.parse(row.expires_at) < Date.now()) return { ok: false, error: '验证码过期了，重新发一封吧' };
  if ((row.tries || 0) >= 5) return { ok: false, error: '试错次数太多，重新发一封吧' };
  const hash = await sha256hex(String(code) + ':' + user.id);
  if (!safeEqual(hash, row.code_hash)) {
    await env.DB.prepare('UPDATE email_codes SET tries = tries + 1 WHERE id = ?').bind(row.id).run();
    return { ok: false, error: '验证码不对' };
  }
  await env.DB.prepare('DELETE FROM email_codes WHERE id = ?').bind(row.id).run();
  return { ok: true };
}

// —— 邀请码 ——
async function checkInvite(env, code) {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return { ok: false, error: '需要一个邀请码' };
  const row = await env.DB.prepare('SELECT code, max_uses, used_count, expires_at FROM invites WHERE UPPER(code) = ?').bind(c).first();
  if (!row) return { ok: false, error: '邀请码不对' };
  if (row.expires_at && Date.parse(row.expires_at) < Date.now()) return { ok: false, error: '邀请码过期了' };
  if ((row.used_count || 0) >= (row.max_uses || 1)) return { ok: false, error: '这个邀请码已经用完了' };
  return { ok: true, code: row.code };
}

// —— 接口 ——
async function doRegister(request, env, url) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '请求格式不对');

  const invite = await checkInvite(env, body.code);
  if (!invite.ok) return fail(400, invite.error);

  const username = String(body.username || '').trim();
  const nickname = String(body.nickname || '').trim() || username;
  const email = String(body.email || '').trim();
  const password = String(body.password || '');

  if (!isName(username)) return fail(400, '账号 2-24 位，字母数字下划线或中文');
  if (!isEmail(email)) return fail(400, '邮箱格式不对');
  if (password.length < 8) return fail(400, '密码至少 8 位');

  const lock = await lockState(env, 'reg:' + (request.headers.get('CF-Connecting-IP') || 'x'));
  if (lock.locked) return fail(429, '试得有点多，' + AUTH_CONF.LOCK_MIN + ' 分钟后再来');

  const ulc = username.toLowerCase();
  const elc = email.toLowerCase();
  const dup = await env.DB.prepare('SELECT username_lc, email_lc FROM users WHERE username_lc = ? OR email_lc = ?').bind(ulc, elc).first();
  if (dup) {
    await bumpFail(env, 'reg:' + (request.headers.get('CF-Connecting-IP') || 'x'));
    if (dup.username_lc === ulc) return fail(409, '这个账号名有人用了');
    return fail(409, '这个邮箱注册过了');
  }

  const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await hashPassword(password, salt, AUTH_CONF.ITER);
  const id = uid('u');

  await env.DB.prepare(
    'INSERT INTO users (id, username, username_lc, nickname, email, email_lc, email_verified, status, pass_hash, pass_salt, pass_iter, invite_code, created_at) ' +
      "VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?, ?)"
  ).bind(id, username, ulc, nickname, email, elc, hash, salt, AUTH_CONF.ITER, invite.code, nowISO()).run();

  const user = { id: id, username: username, nickname: nickname, email: email };
  await issueCode(env, user, 'verify');

  return jsonOut({ ok: true, needVerify: true, email: email, username: username });
}

async function doVerify(request, env, url) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '请求格式不对');
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();
  if (!email || !code) return fail(400, '邮箱和验证码都要填');

  const user = await env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(email).first();
  if (!user) return fail(404, '没找到这个邮箱');
  if (user.email_verified) return fail(409, '这个邮箱已经验证过了，直接登录吧');

  const r = await consumeCode(env, user, 'verify', code);
  if (!r.ok) return fail(400, r.error);

  await env.DB.prepare("UPDATE users SET email_verified = 1, status = 'active' WHERE id = ?").bind(user.id).run();
  if (user.invite_code) {
    await env.DB.prepare('UPDATE invites SET used_count = used_count + 1 WHERE code = ?').bind(user.invite_code).run();
  }

  const token = await createSession(env, request, user.id);
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  return jsonOut({ ok: true, user: publicUser(fresh) }, 200, {
    'Set-Cookie': sessionCookie(token, AUTH_CONF.SESSION_DAYS * 86400, isSecureReq(request, url)),
  });
}

async function doResend(request, env, url) {
  const body = await request.json().catch(function () { return null; });
  const email = String((body && body.email) || '').trim().toLowerCase();
  if (!isEmail(email)) return fail(400, '邮箱格式不对');
  const user = await env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(email).first();
  if (!user) return jsonOut({ ok: true });
  if (user.email_verified) return jsonOut({ ok: true });

  const last = await env.DB.prepare('SELECT created_at FROM email_codes WHERE user_id = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1')
    .bind(user.id, 'verify').first();
  if (last && Date.now() - Date.parse(last.created_at) < AUTH_CONF.RESEND_SEC * 1000) {
    return fail(429, '刚发过，' + AUTH_CONF.RESEND_SEC + ' 秒后再试');
  }
  await issueCode(env, user, 'verify');
  return jsonOut({ ok: true });
}

async function doLogin(request, env, url) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '请求格式不对');
  const account = String(body.account || body.email || body.username || '').trim();
  const password = String(body.password || '');
  if (!account || !password) return fail(400, '账号和密码都要填');

  const key = 'login:' + account.toLowerCase();
  const lock = await lockState(env, key);
  if (lock.locked) {
    const min = Math.max(1, Math.ceil((Date.parse(lock.until) - Date.now()) / 60000));
    return fail(429, '密码试错太多，' + min + ' 分钟后再试');
  }

  const user = await env.DB.prepare('SELECT * FROM users WHERE username_lc = ? OR email_lc = ?').bind(account.toLowerCase(), account.toLowerCase()).first();
  if (!user) {
    await bumpFail(env, key);
    return fail(400, '账号或密码不对');
  }
  const hash = await hashPassword(password, user.pass_salt, user.pass_iter || AUTH_CONF.ITER);
  if (!safeEqual(hash, user.pass_hash)) {
    const r = await bumpFail(env, key);
    if (r.lockedUntil) return fail(429, '密码试错太多，' + AUTH_CONF.LOCK_MIN + ' 分钟后再试');
    return fail(400, '账号或密码不对');
  }
  if (!user.email_verified) {
    return jsonOut({ ok: false, error: '邮箱还没验证', needVerify: true, email: user.email }, 403);
  }

  await clearFails(env, key);
  await env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(nowISO(), user.id).run();
  const token = await createSession(env, request, user.id);
  return jsonOut({ ok: true, user: publicUser(user) }, 200, {
    'Set-Cookie': sessionCookie(token, AUTH_CONF.SESSION_DAYS * 86400, isSecureReq(request, url)),
  });
}

async function doLogout(request, env, url) {
  const token = readCookie(request, 'sid');
  if (token) {
    const h = await sha256hex(token);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(h).run();
  }
  return jsonOut({ ok: true }, 200, { 'Set-Cookie': clearCookie(isSecureReq(request, url)) });
}

async function doForgot(request, env, url) {
  const body = await request.json().catch(function () { return null; });
  const email = String((body && body.email) || '').trim().toLowerCase();
  if (!isEmail(email)) return fail(400, '邮箱格式不对');
  const user = await env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(email).first();
  if (user) await issueCode(env, user, 'reset');
  // 无论有没有这个邮箱都返回成功，避免被用来探测账号
  return jsonOut({ ok: true });
}

async function doReset(request, env, url) {
  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '请求格式不对');
  const email = String(body.email || '').trim().toLowerCase();
  const code = String(body.code || '').trim();
  const password = String(body.password || '');
  if (password.length < 8) return fail(400, '新密码至少 8 位');

  const user = await env.DB.prepare('SELECT * FROM users WHERE email_lc = ?').bind(email).first();
  if (!user) return fail(400, '验证码不对');

  const r = await consumeCode(env, user, 'reset', code);
  if (!r.ok) return fail(400, r.error);

  const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await hashPassword(password, salt, AUTH_CONF.ITER);
  await env.DB.prepare('UPDATE users SET pass_hash = ?, pass_salt = ?, pass_iter = ? WHERE id = ?')
    .bind(hash, salt, AUTH_CONF.ITER, user.id).run();
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id).run();
  return jsonOut({ ok: true });
}

async function doMe(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return jsonOut({ ok: true, user: null });
  return jsonOut({ ok: true, user: publicUser(u) });
}

async function doProfile(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');
  const body = await request.json().catch(function () { return null; });
  const nickname = String((body && body.nickname) || '').trim();
  if (!nickname || nickname.length > AUTH_CONF.NICK_MAX) return fail(400, '昵称 1-24 个字');
  await env.DB.prepare('UPDATE users SET nickname = ? WHERE id = ?').bind(nickname, u.id).run();
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(u.id).first();
  return jsonOut({ ok: true, user: publicUser(fresh) });
}

async function doChangePassword(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');
  const body = await request.json().catch(function () { return null; });
  const oldPassword = String((body && body.oldPassword) || '');
  const password = String((body && body.password) || '');
  if (password.length < 8) return fail(400, '新密码至少 8 位');
  const hash = await hashPassword(oldPassword, u.pass_salt, u.pass_iter || AUTH_CONF.ITER);
  if (!safeEqual(hash, u.pass_hash)) return fail(400, '原密码不对');
  const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const next = await hashPassword(password, salt, AUTH_CONF.ITER);
  await env.DB.prepare('UPDATE users SET pass_hash = ?, pass_salt = ?, pass_iter = ? WHERE id = ?')
    .bind(next, salt, AUTH_CONF.ITER, u.id).run();
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?')
    .bind(u.id, await sha256hex(readCookie(request, 'sid'))).run();
  return jsonOut({ ok: true });
}

async function doDeleteAccount(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');
  const body = await request.json().catch(function () { return null; });
  const password = String((body && body.password) || '');
  const hash = await hashPassword(password, u.pass_salt, u.pass_iter || AUTH_CONF.ITER);
  if (!safeEqual(hash, u.pass_hash)) return fail(400, '密码不对');

  const tables = ['sessions', 'email_codes', 'drafts', 'favorites', 'chats'];
  for (let i = 0; i < tables.length; i++) {
    await env.DB.prepare('DELETE FROM ' + tables[i] + ' WHERE user_id = ?').bind(u.id).run();
  }
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(u.id).run();
  return jsonOut({ ok: true }, 200, { 'Set-Cookie': clearCookie(isSecureReq(request, url)) });
}

async function doHealth(request, env, url) {
  let db = 'down';
  try {
    await env.DB.prepare('SELECT 1 AS x').first();
    db = 'ok';
  } catch (e) {
    // 保底
  }
  const mail = env.EMAIL ? 'email' : (env.RESEND_API_KEY ? 'resend' : 'outbox');
  return jsonOut({ ok: db === 'ok', db: db, mail: mail });
}

// —— 登录后的数据同步：草稿 / 收藏 / 打磨历史 ——
async function doDrafts(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');

  if (request.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT id, title, body, updated_at FROM drafts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200'
    ).bind(u.id).all();
    return jsonOut({ ok: true, drafts: rows.results || [] });
  }

  if (request.method === 'DELETE') {
    const id = url.searchParams.get('id') || '';
    if (!id) return fail(400, '缺 id');
    await env.DB.prepare('DELETE FROM drafts WHERE user_id = ? AND id = ?').bind(u.id, id).run();
    return jsonOut({ ok: true });
  }

  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '请求格式不对');
  const id = String(body.id || uid('d'));
  const title = String(body.title || '未命名').slice(0, 120);
  const text = String(body.body || '').slice(0, 200000);
  await env.DB.prepare(
    'INSERT INTO drafts (id, user_id, title, body, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(id) DO UPDATE SET title = excluded.title, body = excluded.body, updated_at = excluded.updated_at'
  ).bind(id, u.id, title, text, nowISO()).run();
  return jsonOut({ ok: true, id: id });
}

async function doFavorites(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');

  if (request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT tpl_id FROM favorites WHERE user_id = ?').bind(u.id).all();
    return jsonOut({ ok: true, ids: (rows.results || []).map(function (r) { return r.tpl_id; }) });
  }

  const body = await request.json().catch(function () { return null; });
  const ids = Array.isArray(body && body.ids) ? body.ids.slice(0, 500) : [];
  await env.DB.prepare('DELETE FROM favorites WHERE user_id = ?').bind(u.id).run();
  for (let i = 0; i < ids.length; i++) {
    await env.DB.prepare('INSERT OR IGNORE INTO favorites (user_id, tpl_id, created_at) VALUES (?, ?, ?)')
      .bind(u.id, String(ids[i]).slice(0, 80), nowISO()).run();
  }
  return jsonOut({ ok: true, count: ids.length });
}

async function doChats(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');

  if (request.method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT id, feature, question, answer, created_at FROM chats WHERE user_id = ? ORDER BY created_at DESC LIMIT 100'
    ).bind(u.id).all();
    return jsonOut({ ok: true, chats: rows.results || [] });
  }

  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '请求格式不对');
  const feature = String(body.feature || 'misc').slice(0, 20);
  const question = String(body.question || '').slice(0, 4000);
  const answer = String(body.answer || '').slice(0, 40000);
  const id = uid('h');
  await env.DB.prepare(
    'INSERT INTO chats (id, user_id, feature, question, answer, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, u.id, feature, question, answer, nowISO()).run();
  return jsonOut({ ok: true, id: id });
}

// 通用键值：整块 JSON 原样存取（收藏的模板、界面偏好）
async function doKv(request, env, url) {
  const u = await currentUser(request, env);
  if (!u) return fail(401, '先登录');
  const key = String(url.searchParams.get('key') || '').slice(0, 60);

  if (request.method === 'GET') {
    if (!key) {
      const rows = await env.DB.prepare('SELECT key, updated_at FROM user_kv WHERE user_id = ?').bind(u.id).all();
      return jsonOut({ ok: true, keys: rows.results || [] });
    }
    const row = await env.DB.prepare('SELECT value, updated_at FROM user_kv WHERE user_id = ? AND key = ?').bind(u.id, key).first();
    return jsonOut({ ok: true, key: key, value: row ? row.value : null, updatedAt: row ? row.updated_at : null });
  }

  const body = await request.json().catch(function () { return null; });
  if (!body || !body.key) return fail(400, '缺 key');
  const k = String(body.key).slice(0, 60);
  const value = String(body.value == null ? '' : body.value).slice(0, 400000);
  await env.DB.prepare(
    'INSERT INTO user_kv (user_id, key, value, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
  ).bind(u.id, k, value, nowISO()).run();
  return jsonOut({ ok: true });
}

// —— 管理后台：只有 role = 'admin' 的账号能进 ——
async function requireAdmin(request, env) {
  const u = await currentUser(request, env);
  if (!u) return { error: fail(401, '先登录') };
  if ((u.role || 'user') !== 'admin') return { error: fail(403, '这里只有管理员能看') };
  return { user: u };
}

async function doAdminStats(request, env) {
  const gate = await requireAdmin(request, env);
  if (gate.error) return gate.error;

  const one = async function (sql) {
    const r = await env.DB.prepare(sql).first();
    return r ? Number(r.c || 0) : 0;
  };

  const [users, verified, active7, drafts, chats, inviteCodes, mailSent] = await Promise.all([
    one('SELECT COUNT(*) AS c FROM users'),
    one('SELECT COUNT(*) AS c FROM users WHERE email_verified = 1'),
    one("SELECT COUNT(*) AS c FROM users WHERE created_at >= datetime('now','-7 day')"),
    one('SELECT COALESCE(SUM(1),0) AS c FROM drafts'),
    one('SELECT COUNT(*) AS c FROM chats'),
    one('SELECT COUNT(*) AS c FROM invites'),
    one('SELECT COUNT(*) AS c FROM outbox'),
  ]);

  return jsonOut({
    ok: true,
    stats: {
      users: users,
      verified: verified,
      newThisWeek: active7,
      drafts: drafts,
      chats: chats,
      invites: inviteCodes,
      outbox: mailSent,
      mailMode: env.EMAIL ? 'email' : (env.RESEND_API_KEY ? 'resend' : 'outbox'),
      now: nowISO(),
    },
  });
}

async function doAdminUsers(request, env, url) {
  const gate = await requireAdmin(request, env);
  if (gate.error) return gate.error;

  const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100)));

  const sql =
    'SELECT u.id, u.username, u.nickname, u.email, u.email_verified, u.status, u.role, u.created_at, ' +
    '(SELECT COUNT(*) FROM chats c WHERE c.user_id = u.id) AS chat_count, ' +
    '(SELECT COUNT(*) FROM drafts d WHERE d.user_id = u.id) AS draft_count, ' +
    '(SELECT MAX(s.created_at) FROM sessions s WHERE s.user_id = u.id) AS last_login ' +
    'FROM users u ' +
    (q ? 'WHERE u.username LIKE ? OR u.email LIKE ? OR u.nickname LIKE ? ' : '') +
    'ORDER BY u.created_at DESC LIMIT ?';

  const stmt = q
    ? env.DB.prepare(sql).bind('%' + q + '%', '%' + q + '%', '%' + q + '%', limit)
    : env.DB.prepare(sql).bind(limit);

  const rows = await stmt.all();
  const list = (rows.results || []).map(function (r) {
    return {
      id: r.id,
      username: r.username,
      nickname: r.nickname || r.username,
      email: r.email,
      emailVerified: !!r.email_verified,
      status: r.status,
      role: r.role || 'user',
      createdAt: r.created_at,
      lastLogin: r.last_login,
      chats: Number(r.chat_count || 0),
      drafts: Number(r.draft_count || 0),
    };
  });

  const invites = await env.DB.prepare('SELECT code, note, used_count, max_uses, created_at FROM invites ORDER BY created_at DESC').all();

  return jsonOut({ ok: true, total: list.length, users: list, invites: invites.results || [] });
}

async function doAdminInvite(request, env) {
  const gate = await requireAdmin(request, env);
  if (gate.error) return gate.error;

  const body = await request.json().catch(function () { return null; });
  if (!body) return fail(400, '缺参数');

  // 删除邀请码
  if (request.method === 'DELETE') {
    if (!body.code) return fail(400, '缺 code');
    await env.DB.prepare('DELETE FROM invites WHERE code = ?').bind(String(body.code)).run();
    return jsonOut({ ok: true });
  }

  // 新建邀请码
  const code = String(body.code || '').trim().toUpperCase().slice(0, 40);
  if (!code) return fail(400, '缺 code');
  const maxUses = Math.min(999, Math.max(1, Number(body.maxUses || 1)));
  const note = String(body.note || '').slice(0, 120);
  await env.DB.prepare(
    'INSERT INTO invites (code, note, max_uses, used_count, created_at) VALUES (?, ?, ?, 0, ?) ' +
      'ON CONFLICT(code) DO UPDATE SET max_uses = excluded.max_uses, note = excluded.note'
  ).bind(code, note, maxUses, nowISO()).run();
  return jsonOut({ ok: true, code: code });
}

// —— 路由 ——
async function handleAuth(request, env, url) {
  const path = url.pathname;
  if (path === '/api/health') return doHealth(request, env, url);

  // 只接受同源写请求，挡掉跨站表单提交
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const origin = request.headers.get('Origin') || '';
    if (origin) {
      let host = '';
      try {
        host = new URL(origin).host;
      } catch (e) {
        host = '';
      }
      if (host && host !== url.host) return fail(403, '来源不对');
    }
  }

  const routes = {
    '/api/auth/register': doRegister,
    '/api/auth/verify': doVerify,
    '/api/auth/resend': doResend,
    '/api/auth/login': doLogin,
    '/api/auth/logout': doLogout,
    '/api/auth/forgot': doForgot,
    '/api/auth/reset': doReset,
    '/api/auth/me': doMe,
    '/api/auth/profile': doProfile,
    '/api/auth/password': doChangePassword,
    '/api/auth/delete': doDeleteAccount,
    '/api/drafts': doDrafts,
    '/api/favorites': doFavorites,
    '/api/chats': doChats,
    '/api/kv': doKv,
    '/api/admin/stats': doAdminStats,
    '/api/admin/users': doAdminUsers,
    '/api/admin/invites': doAdminInvite,
  };
  const fn = routes[path];
  if (!fn) return fail(404, '没有这个接口');
  try {
    return await fn(request, env, url);
  } catch (e) {
    return fail(500, '服务器打了个嗝：' + (e && e.message ? e.message : 'unknown'));
  }
}
