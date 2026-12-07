'use strict';
const crypto = require('node:crypto');
const config = require('./config');
const { db } = require('./store');

// 固定系统管理账号：密码由环境变量控制，注册接口不开放该账号名
const ADMIN_USER = {
  id: 'admin',
  name: '超级管理员',
  role: 'admin',
  password: process.env.HUB_ADMIN_PASSWORD || 'Admin@2026',
};

// ---------- 密码哈希：node 内置 scrypt，无需外部依赖 ----------
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(password, stored) {
  try {
    const [algo, salt, hash] = String(stored).split('$');
    if (algo !== 'scrypt' || !salt || !hash) return false;
    const calc = crypto.scryptSync(String(password), salt, 32);
    const want = Buffer.from(hash, 'hex');
    return calc.length === want.length && crypto.timingSafeEqual(calc, want);
  } catch { return false; }
}

// ---------- 种子账号 ----------
// 超级管理员每次启动都校正密码（保证固定凭证生效）；
// 原 owner/mate1/mate2 作为内置账号迁移进来（普通权限），避免历史数据 created_by 断链。
function seedUsers() {
  const upsert = db.prepare(`INSERT INTO users (id, name, role, password_hash, source) VALUES (?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, role=excluded.role, password_hash=excluded.password_hash, source=excluded.source`);
  upsert.run(ADMIN_USER.id, ADMIN_USER.name, ADMIN_USER.role, hashPassword(ADMIN_USER.password), 'seed');
  const compat = [
    { id: 'owner', name: '素材负责人', password: process.env.HUB_OWNER_PASSWORD || 'owner123' },
    { id: 'mate1', name: '协作同事 A', password: process.env.HUB_MATE1_PASSWORD || 'mate123' },
    { id: 'mate2', name: '协作同事 B', password: process.env.HUB_MATE2_PASSWORD || 'mate123' },
  ];
  for (const u of compat) {
    if (!db.prepare('SELECT id FROM users WHERE id=?').get(u.id))
      db.prepare('INSERT INTO users (id,name,role,password_hash,source) VALUES (?,?,?,?,?)')
        .run(u.id, u.name, 'owner', hashPassword(u.password), 'seed');
  }
}
seedUsers();

function publicUser(row) {
  return { id: row.id, name: row.name, role: row.role };
}
function findUser(id) {
  return db.prepare('SELECT * FROM users WHERE id=?').get(String(id || '').toLowerCase());
}

// ---------- 会话 token ----------
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', config.secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const want = crypto.createHmac('sha256', config.secret).update(body).digest('base64url');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    const row = findUser(payload.u);
    return row ? publicUser(row) : null;
  } catch { return null; }
}
function cookie(req) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === 'hub_session') return verify(v.join('='));
  }
  return null;
}
function requireAuth(req, res, next) {
  req.user = cookie(req);
  if (!req.user) return res.status(401).json({ error: '请先登录' });
  next();
}
/** 普通账号（owner）与超级管理员（admin）都视为可创作者；清仓除外 */
function canCreate(user) {
  return !!user && (user.role === 'owner' || user.role === 'admin');
}
function isAdmin(user) {
  return !!user && user.role === 'admin';
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req.user)) return res.status(403).json({ error: '仅超级管理员可执行此操作' });
  next();
}

module.exports = {
  ADMIN_USER, hashPassword, verifyPassword, seedUsers, findUser, publicUser,
  sign, verify, cookie, requireAuth, canCreate, isAdmin, requireAdmin,
  // 兼容旧引用：requireOwner 现在表示"可创作者"（普通账号/超管都行）
  requireOwner: (req, res, next) => {
    if (!canCreate(req.user)) return res.status(403).json({ error: '仅注册账号可执行此操作' });
    next();
  },
};
