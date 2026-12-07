'use strict';
const express = require('express');
const { db, audit } = require('../store');
const {
  ADMIN_USER, hashPassword, verifyPassword, findUser, publicUser,
  sign, cookie, requireAuth,
} = require('../auth');

const router = express.Router();

// 经 Cloudflare Tunnel 访问时是 HTTPS（cloudflared 会带 X-Forwarded-Proto），
// 此时给会话 Cookie 加 Secure；本机 HTTP 访问保持原样，避免登录失效。
function isHttps(req) {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
function setSession(req, res, user) {
  const token = sign({ u: user.id, exp: Date.now() + 7 * 24 * 3600 * 1000 });
  const secure = isHttps(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `hub_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=604800`);
}

router.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const row = findUser(username);
  if (!row || !verifyPassword(password, row.password_hash))
    return res.status(401).json({ error: '账号或密码不对' });
  db.prepare('UPDATE users SET last_login_at=datetime(\'now\') WHERE id=?').run(row.id);
  audit(row.id, 'login', 'user', null, { role: row.role });
  setSession(req, res, row);
  res.json({ user: publicUser(row) });
});

/** 注册：只允许普通账号；系统保留账号名静默拒绝，不对外暴露内部角色 */
const RESERVED_USERNAMES = new Set([ADMIN_USER.id, 'owner', 'mate1', 'mate2']);
router.post('/register', (req, res) => {
  const username = String((req.body || {}).username || '').trim().toLowerCase();
  const password = String((req.body || {}).password || '');
  const name = String((req.body || {}).name || '').trim();
  if (!/^[a-z0-9_]{3,24}$/.test(username))
    return res.status(400).json({ error: '账号需 3–24 位小写字母、数字或下划线' });
  if (password.length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  if (RESERVED_USERNAMES.has(username) || findUser(username))
    return res.status(409).json({ error: '账号已存在，换个账号名' });
  try {
    db.prepare('INSERT INTO users (id,name,role,password_hash,source) VALUES (?,?,?,?,?)')
      .run(username, name || username, 'owner', hashPassword(password), 'registered');
    audit(username, 'register', 'user', null, { name: name || username });
    setSession(req, res, findUser(username)); // 注册后直接登录
    res.status(201).json({ user: publicUser(findUser(username)) });
  } catch (e) {
    res.status(400).json({ error: `注册失败：${e.message}` });
  }
});

router.post('/logout', (req, res) => {
  const secure = isHttps(req) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `hub_session=; Path=/; HttpOnly; SameSite=Lax${secure}; Max-Age=0`);
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
