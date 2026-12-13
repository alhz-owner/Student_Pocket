const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MAX_MB = Number(process.env.MAX_MB || 500); // সর্বোচ্চ ফাইল সাইজ (MB)
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const DB_FILE = path.join(__dirname, 'data.json');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

let db = {};
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) {}
const save = () => fs.writeFile(DB_FILE, JSON.stringify(db), () => {});

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex'))
  }),
  limits: { fileSize: MAX_MB * 1024 * 1024 }
});

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

// ফাইলের তালিকা (মালিকের টোকেন পাঠানো হয় না)
app.get('/api/files', (req, res) => {
  const list = Object.values(db)
    .sort((a, b) => b.ts - a.ts)
    .map(({ token, disk, ...pub }) => pub);
  res.json(list);
});

// আপলোড
app.post('/api/upload', upload.array('files', 20), (req, res) => {
  const out = (req.files || []).map(f => {
    const id = f.filename;
    const name = Buffer.from(f.originalname, 'latin1').toString('utf8').replace(/[\\/\0]/g, '_').slice(0, 200);
    const token = crypto.randomBytes(16).toString('hex');
    db[id] = { id, name, size: f.size, mime: f.mimetype, ts: Date.now(), downloads: 0, token, disk: id };
    return { id, token };
  });
  save();
  res.json(out);
});
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `ফাইল ${MAX_MB}MB এর বেশি বড় হতে পারবে না` });
  res.status(500).json({ error: 'আপলোড ব্যর্থ হয়েছে' });
});

// ডাউনলোড (শেয়ার লিংক: /d/ফাইলআইডি)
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

// মুছে ফেলা (শুধু আপলোডকারী, টোকেন দিয়ে)
app.delete('/api/files/:id', (req, res) => {
  const f = db[req.params.id];
  if (!f) return res.sendStatus(404);
  if (req.get('x-token') !== f.token) return res.sendStatus(403);
  fs.unlink(path.join(UPLOAD_DIR, f.disk), () => {});
  delete db[f.id]; save();
  res.sendStatus(204);
});

app.listen(PORT, () => console.log(`O7 চালু হয়েছে: http://localhost:${PORT}`));
