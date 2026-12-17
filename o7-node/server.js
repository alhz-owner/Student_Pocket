const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_MB = Number(process.env.MAX_MB || 500);      // সর্বোচ্চ ফাইল সাইজ (MB)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'O7'; // অ্যাডমিন পাসওয়ার্ড (Render-এর Environment-এ বদলানো যাবে)
// ফাইল ও তথ্য যেখানে জমা হবে। Render-এ Persistent Disk দিলে DATA_DIR=/data সেট করুন
const DATA_DIR = process.env.DATA_DIR || __dirname;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'data.json');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

let db = {};
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
const save = () => {
  const tmp = DB_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(db), err => { if (!err) fs.rename(tmp, DB_FILE, () => {}); });
};

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex'))
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024 }
});

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// অ্যাডমিন যাচাই: পাসওয়ার্ড সার্ভারে মেলানো হয়। ১০ বার ভুল হলে ১০ মিনিট আটকে দেওয়া হয়
const sha = v => crypto.createHash('sha256').update(String(v)).digest();
const fails = new Map();
function adminOnly(req, res, next) {
  const r = fails.get(req.ip) || { n: 0, t: Date.now() };
  if (Date.now() - r.t > 600000) { r.n = 0; r.t = Date.now(); }
  if (r.n >= 10) return res.status(429).json({ error: 'অনেকবার ভুল হয়েছে, কিছুক্ষণ পর আবার চেষ্টা করুন' });
  let pw = '';
  try { pw = decodeURIComponent(req.get('x-admin') || ''); } catch (e) {}
  if (crypto.timingSafeEqual(sha(pw), sha(ADMIN_PASSWORD))) { fails.delete(req.ip); return next(); }
  r.n++; fails.set(req.ip, r);
  res.status(403).json({ error: 'ভুল পাসওয়ার্ড' });
}
app.use(express.static(path.join(__dirname, 'public')));

// O7 APK Extractor অ্যাপ ডাউনলোড (app/ ফোল্ডারের ফাইল)
const EXTRACTOR = path.join(__dirname, 'app', 'O7-APK-Extractor.apk');
app.get('/api/extractor', (req, res) => {
  try { res.json({ size: fs.statSync(EXTRACTOR).size }); } catch (e) { res.sendStatus(404); }
});
app.get('/extractor', (req, res) => {
  if (!fs.existsSync(EXTRACTOR)) return res.status(404).send('অ্যাপটি পাওয়া যায়নি');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type('application/vnd.android.package-archive');
  res.download(EXTRACTOR, 'O7-APK-Extractor.apk');
});

app.post('/api/admin/check', adminOnly, (req, res) => res.json({ ok: true }));

// ফাইলের তালিকা (সবার জন্য, মালিকের টোকেন পাঠানো হয় না)
app.get('/api/files', (req, res) => {
  const list = Object.values(db)
    .sort((a, b) => b.ts - a.ts)
    .map(({ token, disk, ...pub }) => pub);
  res.json(list);
});

// আপলোড: শুধু অ্যাডমিন, যেকোনো ধরনের ফাইল
app.post('/api/upload', adminOnly, upload.array('files', 20), (req, res) => {
  const out = (req.files || []).map(f => {
    const id = f.filename;
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8').replace(/[\\/\0]/g, '_').slice(0, 200);
    db[id] = { id, name, size: f.size, mime: f.mimetype, ts: Date.now(), downloads: 0, disk: id };
    return { id };
  });
  save();
  res.json(out);
});
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `ফাইল ${MAX_MB}MB এর বেশি বড় হতে পারবে না` });
  res.status(500).json({ error: 'আপলোড ব্যর্থ হয়েছে' });
});

// ডাউনলোড (শেয়ার লিংক: /d/ফাইলআইডি) — সবসময় ডাউনলোড হিসেবে যায়, ব্রাউজারে চলে না
app.get('/d/:id', (req, res) => {
  const f = db[req.params.id];
  if (!f) return res.status(404).send('ফাইলটি পাওয়া যায়নি');
  f.downloads++; save();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.download(path.join(UPLOAD_DIR, f.disk), f.name);
});

// ছবির প্রিভিউ (শুধু নিরাপদ ইমেজ টাইপ)
app.get('/p/:id', (req, res) => {
  const f = db[req.params.id];
  if (!f || !/^image\/(png|jpe?g|gif|webp)$/.test(f.mime)) return res.sendStatus(404);
  res.setHeader('Content-Type', f.mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(path.join(UPLOAD_DIR, f.disk)).pipe(res);
});

// মুছে ফেলা: শুধু অ্যাডমিন প্যানেল থেকে। কোনো অটোমেটিক মোছার সিস্টেম নেই
app.delete('/api/files/:id', adminOnly, (req, res) => {
  const f = db[req.params.id];
  if (!f) return res.sendStatus(404);
  fs.unlink(path.join(UPLOAD_DIR, f.disk), () => {});
  delete db[f.id]; save();
  res.sendStatus(204);
});

app.listen(PORT, () => console.log(`O7 চালু হয়েছে: http://localhost:${PORT} | ডেটা: ${DATA_DIR}`));
