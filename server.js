import express from 'express';
import cors from 'cors';
import axios from 'axios';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
const DB_FILE = path.join(DATA_DIR, 'db.json');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(cors({ origin: true, credentials: true }));
app.use(express.static(__dirname));
app.use(express.json({ limit: '10mb' }));

// ============ JSON DATABASE ============
function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = { users: [], transactions: [], premium: [], notes: [], config: { maintenance: false }, adminSessions: [] };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { users: [], transactions: [], premium: [], notes: [], config: { maintenance: false }, adminSessions: [] }; }
}
function saveDB(db) { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }

// Seed admin
const db0 = loadDB();
if (!db0.users.find(u => u.username === process.env.ADMIN_ID)) {
  db0.users.push({
    id: crypto.randomUUID(), username: process.env.ADMIN_ID,
    passwordHash: crypto.createHash('sha256').update(process.env.ADMIN_PASSWORD).digest('hex'),
    balance: 0, isAdmin: true, isBanned: false, createdAt: Date.now()
  });
  saveDB(db0);
}

const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');
const uid = () => crypto.randomUUID();

// ============ AUTH ============
app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || username.length < 3) return res.status(400).json({ error: 'Username min 3 karakter' });
  if (!password || password.length < 4) return res.status(400).json({ error: 'Password min 4 karakter' });
  const db = loadDB();
  if (db.users.find(u => u.username.toLowerCase() === username.toLowerCase()))
    return res.status(409).json({ error: 'Username sudah dipakai' });
  const user = { id: uid(), username, passwordHash: hash(password), balance: 0, isAdmin: false, isBanned: false, createdAt: Date.now() };
  db.users.push(user); saveDB(db);
  res.json({ id: user.id, username: user.username, balance: user.balance, isAdmin: false });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const db = loadDB();
  const user = db.users.find(u => u.username.toLowerCase() === String(username || '').toLowerCase());
  if (!user || user.passwordHash !== hash(password || '')) return res.status(401).json({ error: 'Username/password salah' });
  if (user.isBanned) return res.status(403).json({ error: 'Akun diblokir' });
  res.json({ id: user.id, username: user.username, balance: user.balance, isAdmin: user.isAdmin });
});

// ============ USER BALANCE & PREMIUM ============
app.get('/api/me/:userId', (req, res) => {
  const db = loadDB();
  const user = db.users.find(u => u.id === req.params.userId);
  if (!user) return res.status(404).json({ error: 'User tidak ditemukan' });
  const now = Date.now();
  const premium = db.premium.filter(p => p.userId === user.id && (p.expiresAt === null || p.expiresAt > now));
  res.json({ id: user.id, username: user.username, balance: user.balance, isAdmin: user.isAdmin, premium });
});

app.post('/api/buy-premium', (req, res) => {
  const { userId, toolId, pkg } = req.body || {};
  const PRICES = { '1day': 500, '3day': 2000, 'permanent': 5000 };
  if (!PRICES[pkg]) return res.status(400).json({ error: 'Paket tidak valid' });
  const cost = PRICES[pkg];
  const db = loadDB();
  const user = db.users.find(u => u.id === userId);
  if (!user) return res.status(404).json({ error: 'User tidak ditemukan' });
  if (user.balance < cost) return res.status(400).json({ error: 'Saldo tidak cukup. Top up dulu.' });
  user.balance -= cost;
  let expiresAt = null;
  if (pkg === '1day') expiresAt = Date.now() + 86400000;
  else if (pkg === '3day') expiresAt = Date.now() + 3 * 86400000;
  db.premium.push({ id: uid(), userId, toolId, expiresAt, createdAt: Date.now(), pkg });
  saveDB(db);
  res.json({ success: true, balance: user.balance, expiresAt });
});

app.get('/api/premium-check/:userId/:toolId', (req, res) => {
  const db = loadDB();
  const now = Date.now();
  const p = db.premium.find(x => x.userId === req.params.userId && x.toolId === req.params.toolId && (x.expiresAt === null || x.expiresAt > now));
  res.json({ active: !!p, expiresAt: p ? p.expiresAt : null });
});

// ============ AIRPAY PAYMENT ============
app.post('/api/create-payment', async (req, res) => {
  try {
    const { userId, amount, description } = req.body || {};
    if (!userId || !amount || amount <= 0) return res.status(400).json({ error: 'Data tidak valid' });
    const db = loadDB();
    const user = db.users.find(u => u.id === userId);
    if (!user) return res.status(404).json({ error: 'User tidak ditemukan' });

    const extId = 'ZEN-' + Date.now() + '-' + Math.floor(Math.random() * 999);
    const resp = await axios.post('https://airpaygateway.site/api/qris/create', {
      amount, external_id: extId, description: description || 'Top Up Zenfix'
    }, {
      headers: { 'X-API-Key': process.env.AIRPAY_API_KEY, 'Content-Type': 'application/json' },
      timeout: 30000
    });
    const data = resp.data;
    const qr = data.qr_string || data.qr_data || data.qr || data.data?.qr_string || data.data?.qr;
    if (!qr) return res.status(502).json({ error: 'QR tidak diterima', detail: data });

    db.transactions.push({
      id: uid(), extId, userId, amount, description: description || '',
      status: 'pending', qr, createdAt: Date.now()
    });
    saveDB(db);
    res.json({ success: true, extId, qr, amount });
  } catch (err) {
    console.error('create-payment:', err.response?.data || err.message);
    res.status(500).json({ error: 'Gagal buat pembayaran', detail: err.response?.data || err.message });
  }
});

app.get('/api/status/:extId', async (req, res) => {
  const db = loadDB();
  let trx = db.transactions.find(t => t.extId === req.params.extId);
  if (!trx) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });

  // Kalau masih pending, cek ke Airpay
  if (trx.status === 'pending') {
    try {
      const resp = await axios.get(`https://airpaygateway.site/api/qris/status/${trx.extId}`, {
        headers: { 'X-API-Key': process.env.AIRPAY_API_KEY },
        timeout: 15000
      });
      const st = String(resp.data?.status || resp.data?.data?.status || '').toLowerCase();
      if (['paid', 'settlement', 'success'].includes(st)) {
        trx.status = 'paid';
        trx.paidAt = Date.now();
        const user = db.users.find(u => u.id === trx.userId);
        if (user && !trx.credited) {
          user.balance += trx.amount;
          trx.credited = true;
        }
        saveDB(db);
      } else if (['expired', 'failed', 'cancel'].includes(st)) {
        trx.status = st; saveDB(db);
      }
    } catch (e) { /* ignore */ }
  }
  res.json({ status: trx.status, amount: trx.amount });
});

// Webhook Airpay (opsional, verifikasi signature)
app.post('/api/webhook/airpay', express.raw({ type: '*/*' }), (req, res) => {
  try {
    const raw = req.body.toString('utf8');
    const sig = req.headers['x-callback-signature'] || req.headers['x-airpay-signature'] || '';
    const secret = process.env.AIRPAY_WEBHOOK_SECRET || '';
    if (secret && sig) {
      const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
      if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)))
        return res.status(401).send('Invalid signature');
    }
    const payload = JSON.parse(raw);
    const db = loadDB();
    const trx = db.transactions.find(t => t.extId === payload.external_id);
    if (trx && trx.status !== 'paid' && ['paid','settlement','success'].includes(String(payload.status||'').toLowerCase())) {
      trx.status = 'paid'; trx.paidAt = Date.now();
      const user = db.users.find(u => u.id === trx.userId);
      if (user && !trx.credited) { user.balance += trx.amount; trx.credited = true; }
      saveDB(db);
    }
    res.json({ received: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ============ TOOLS PROXY (IZZXD) ============
const IZZXD = 'https://api.izzxd.my.id';
const TOOL_MAP = {
  ffguest: { path: '/api/tools/ffguest' },
  'emailnator-gen': { path: '/api/tools/emailnator-generate' },
  'emailnator-inbox': { path: '/api/tools/emailnator-inbox', q: ['email'] },
  'tempmail-gen': { path: '/api/tools/tempmail-generate', q: ['provider'] },
  'tempmail-inbox': { path: '/api/tools/tempmail-inbox', q: ['email'] },
  wachannel: { path: '/api/whatsapp/wachannel', q: ['url'] },
  auralys: { path: '/api/maker/auralys', q: ['image','spotify1','spotify2','spotify3','spotify4','version','ratio'] },
  auralysv2: { path: '/api/maker/auvalys-v2', q: ['media','spotify1','spotify2','spotify3','spotify4','audio_song','model','ratio','duration'] },
  carboncode: { path: '/api/maker/carbon-code', q: ['code','lang','theme'] },
  komikcast: { path: '/api/manga/komikcast-detail', q: ['url'] },
  komikcastdl: { path: '/api/manga/komikcast-dl', q: ['url'] },
  dprsearch: { path: '/api/dpr/search', q: ['query'] },
  dprdetail: { path: '/api/dpr/detail', q: ['id'] },
  fakedana: { path: '/api/maker/fake-dana', q: ['theme'] },
  fakegopay: { path: '/api/maker/fake-gopay' },
  tiktokdl: { path: '/api/downloader/tiktok', q: ['url'] },
  tiktokmusic: { path: '/api/downloader/tiktok-music', q: ['url'] },
  tiktokv2: { path: '/api/downloader/tiktok-v2', q: ['url'] },
  tiktokv3: { path: '/api/downloader/tiktok-v3', q: ['url'] }
};
app.post('/api/tool/:toolId', async (req, res) => {
  try {
    const tool = TOOL_MAP[req.params.toolId];
    if (!tool) return res.status(404).json({ error: 'Tool tidak terdaftar' });
    const params = new URLSearchParams();
    (tool.q || []).forEach(k => { if (req.body[k]) params.set(k, req.body[k]); });
    params.set('apikey', process.env.IZZXD_API_KEY);
    const url = `${IZZXD}${tool.path}?${params.toString()}`;
    const resp = await axios.get(url, { timeout: 60000 });
    res.json(resp.data);
  } catch (err) {
    res.status(500).json({ error: err.response?.data || err.message });
  }
});

// ============ ADMIN ============
app.post('/api/admin/login', (req, res) => {
  const { id, password } = req.body || {};
  if (id !== process.env.ADMIN_ID || password !== process.env.ADMIN_PASSWORD)
    return res.status(401).json({ error: 'ID/password salah' });
  const db = loadDB();
  const token = crypto.randomBytes(32).toString('hex');
  db.adminSessions = (db.adminSessions || []).filter(s => s.expiresAt > Date.now());
  db.adminSessions.push({ token, expiresAt: Date.now() + 3 * 86400000 });
  saveDB(db);
  res.json({ token });
});
function verifyAdmin(req, res, next) {
  const t = req.headers['x-admin-token'];
  const db = loadDB();
  const s = (db.adminSessions || []).find(x => x.token === t && x.expiresAt > Date.now());
  if (!s) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
app.get('/api/admin/users', verifyAdmin, (req, res) => {
  const db = loadDB();
  res.json(db.users.map(u => ({ id: u.id, username: u.username, balance: u.balance, isBanned: u.isBanned, isAdmin: u.isAdmin, createdAt: u.createdAt })));
});
app.post('/api/admin/ban', verifyAdmin, (req, res) => {
  const db = loadDB(); const u = db.users.find(x => x.id === req.body.userId);
  if (u) { u.isBanned = !!req.body.ban; saveDB(db); }
  res.json({ success: true });
});
app.post('/api/admin/delete-user', verifyAdmin, (req, res) => {
  const db = loadDB(); db.users = db.users.filter(x => x.id !== req.body.userId);
  db.premium = db.premium.filter(x => x.userId !== req.body.userId); saveDB(db);
  res.json({ success: true });
});
app.post('/api/admin/credit', verifyAdmin, (req, res) => {
  const db = loadDB(); const u = db.users.find(x => x.id === req.body.userId);
  if (u) { u.balance += Number(req.body.amount || 0); saveDB(db); }
  res.json({ success: true });
});
app.get('/api/admin/transactions', verifyAdmin, (req, res) => {
  const db = loadDB(); res.json(db.transactions.slice().reverse().slice(0, 200));
});
app.post('/api/admin/maintenance', verifyAdmin, (req, res) => {
  const db = loadDB(); db.config.maintenance = !!req.body.on; saveDB(db);
  res.json({ maintenance: db.config.maintenance });
});
app.get('/api/config', (req, res) => {
  const db = loadDB(); res.json(db.config || { maintenance: false });
});
app.get('/api/admin/notes', verifyAdmin, (req, res) => {
  const db = loadDB(); res.json(db.notes || []);
});
app.post('/api/admin/add-note', verifyAdmin, (req, res) => {
  const db = loadDB();
  db.notes = db.notes || [];
  db.notes.push({ id: uid(), note: req.body.note || '', userId: req.body.userId || null, createdAt: Date.now() });
  saveDB(db); res.json({ success: true });
});

app.listen(PORT, () => console.log(`🚀 Zenfix backend → http://localhost:${PORT}`));