// O7 — premium digital store. Env: PORT, DATA_DIR, SESSION_SECRET, ADMIN_INITIAL_PASSWORD, MAX_UPLOAD_MB, NODE_ENV
const express = require('express'), multer = require('multer'), Database = require('better-sqlite3'),
  bcrypt = require('bcryptjs'), session = require('express-session'), rateLimit = require('express-rate-limit'),
  FileType = require('file-type'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000, PROD = process.env.NODE_ENV === 'production';
const DATA = process.env.DATA_DIR || path.join(__dirname, 'storage');
const UP = path.join(DATA, 'uploads'), TH = path.join(DATA, 'thumbnails');
[UP, TH].forEach(d => fs.mkdirSync(d, { recursive: true }));
const HARD_MAX = (+process.env.MAX_UPLOAD_MB || 2048) * 1048576;

const db = new Database(path.join(DATA, 'o7.db'));
db.pragma('journal_mode = WAL');
db.exec(`
create table if not exists categories(id integer primary key autoincrement,name text not null unique,description text default '',icon text default '📁',is_visible integer default 1,created_at text default CURRENT_TIMESTAMP);
create table if not exists files(id integer primary key autoincrement,name text not null,original_filename text not null,stored_filename text not null,description text default '',extension text,mime_type text,file_size integer,category_id integer references categories(id),thumbnail_path text,download_count integer default 0,is_featured integer default 0,is_published integer default 1,created_at text default CURRENT_TIMESTAMP,updated_at text default CURRENT_TIMESTAMP);
create table if not exists admin(id integer primary key,password_hash text not null,created_at text default CURRENT_TIMESTAMP,updated_at text default CURRENT_TIMESTAMP);
create table if not exists settings(id integer primary key,website_name text default 'O7',max_file_size integer,accent text default '#8b5cf6',updated_at text default CURRENT_TIMESTAMP);`);
if (!db.prepare('select count(*) c from categories').get().c) {
  const ins = db.prepare('insert into categories(name,icon,description) values(?,?,?)');
  [['Applications', '📱'], ['Games', '🎮'], ['Images', '🖼️'], ['Videos', '🎬'], ['Documents', '📄'], ['Music & Audio', '🎧'], ['ZIP & RAR', '🗜️'], ['Other Files', '📦']].forEach(c => ins.run(c[0], c[1], ''));
}
if (!db.prepare('select 1 from admin').get())
  db.prepare('insert into admin(id,password_hash) values(1,?)').run(bcrypt.hashSync(process.env.ADMIN_INITIAL_PASSWORD || 'O7', 12));
if (!db.prepare('select 1 from settings').get()) db.prepare('insert into settings(id,max_file_size) values(1,?)').run(HARD_MAX);

const GROUPS = {
  apps: ['apk', 'xapk', 'aab'], images: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg'], videos: ['mp4', 'mkv', 'mov', 'webm'],
  documents: ['pdf', 'doc', 'docx', 'txt', 'xlsx', 'pptx', 'csv', 'rtf'], audio: ['mp3', 'wav', 'ogg', 'm4a'], archives: ['zip', 'rar', '7z']
};
const ALLOWED = new Set(Object.values(GROUPS).flat());
const grp = e => Object.keys(GROUPS).find(k => GROUPS[k].includes(e)) || 'other';
const CAT_BY_GROUP = { apps: 'Applications', images: 'Images', videos: 'Videos', documents: 'Documents', audio: 'Music & Audio', archives: 'ZIP & RAR', other: 'Other Files' };
const MAGIC = { jpg: ['jpg'], jpeg: ['jpg'], png: ['png'], gif: ['gif'], webp: ['webp'], mp4: ['mp4', 'm4v'], mov: ['mov', 'mp4'], mkv: ['mkv'], webm: ['webm'], pdf: ['pdf'], zip: ['zip'], mp3: ['mp3'], ogg: ['ogg', 'oga'], wav: ['wav'], '7z': ['7z'], rar: ['rar'], docx: ['docx', 'zip'], xlsx: ['xlsx', 'zip'], pptx: ['pptx', 'zip'], apk: ['apk', 'zip'], xapk: ['zip'], aab: ['zip'], m4a: ['m4a', 'mp4'] };
const MIMES = { txt: 'text/plain', csv: 'text/csv', svg: 'image/svg+xml', apk: 'application/vnd.android.package-archive', mkv: 'video/x-matroska', rtf: 'application/rtf' };
const INLINE = /^(image\/(jpeg|png|gif|webp)|video\/|audio\/|application\/pdf)/;

const app = express();
if (PROD) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (PROD && req.headers['x-forwarded-proto'] !== 'https') return res.redirect(301, 'https://' + req.headers.host + req.url);
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  next();
});
let secret = process.env.SESSION_SECRET;
if (!secret) { secret = crypto.randomBytes(32).toString('hex'); console.warn('SESSION_SECRET not set: admin sessions reset on restart.'); }
app.use(express.json({ limit: '100kb' }));
app.use(session({ name: 'o7.sid', secret, resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: 'strict', secure: PROD, maxAge: 8 * 3600e3 } }));

const err = (res, code, msg) => res.status(code).json({ error: msg });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const auth = (req, res, next) => {
  if (!req.session.admin) return err(res, 401, 'Admin login required.');
  if (!['GET', 'HEAD'].includes(req.method) && req.get('x-csrf-token') !== req.session.csrf) return err(res, 403, 'Invalid CSRF token. Reload the page.');
  next();
};

const store = multer({
  storage: multer.diskStorage({ destination: (r, f, cb) => cb(null, f.fieldname === 'thumbnail' ? TH : UP), filename: (r, f, cb) => cb(null, crypto.randomBytes(16).toString('hex')) }),
  limits: { fileSize: HARD_MAX, files: 21 }
}).fields([{ name: 'files', maxCount: 20 }, { name: 'thumbnail', maxCount: 1 }]);
const rm = p => { try { fs.unlinkSync(p); } catch (e) { } };
const clean = s => String(s || '').replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200);

async function validateFile(f, maxSize) {
  const ext = path.extname(f.originalname).slice(1).toLowerCase();
  if (!ALLOWED.has(ext)) throw new Error(`.${ext || '?'} files are not allowed.`);
  if (f.size > maxSize) throw new Error('File exceeds the maximum upload size.');
  const det = await FileType.fromFile(f.path);
  if (MAGIC[ext] && (!det || !MAGIC[ext].includes(det.ext))) throw new Error(`File content does not match .${ext}.`);
  if (['txt', 'csv', 'svg'].includes(ext) && fs.readFileSync(f.path).includes(0)) throw new Error(`File content does not match .${ext}.`);
  return { ext, mime: MIMES[ext] || (det && det.mime) || 'application/octet-stream' };
}
async function validateThumb(f) {
  const det = f && await FileType.fromFile(f.path);
  if (!det || !['jpg', 'png', 'webp'].includes(det.ext)) throw new Error('Thumbnail must be a JPG, PNG or WEBP image.');
}

const settings = () => db.prepare('select * from settings where id=1').get();
const pub = r => ({ id: r.id, name: r.name, description: r.description, extension: r.extension, mime_type: r.mime_type, file_size: r.file_size, category_id: r.category_id, category: r.category, download_count: r.download_count, is_featured: !!r.is_featured, is_published: !!r.is_published, has_thumb: !!r.thumbnail_path, group: grp(r.extension), created_at: r.created_at, original_filename: r.original_filename });
function listFiles(q, admin) {
  const w = [], p = [];
  if (!admin) w.push('f.is_published=1', 'c.is_visible=1');
  if (q.q) { const l = `%${String(q.q).replace(/[%_]/g, '')}%`; w.push('(f.name like ? or f.description like ? or f.extension like ? or c.name like ?)'); p.push(l, l, l, l); }
  if (q.type && q.type !== 'all') {
    if (GROUPS[q.type]) { w.push(`f.extension in (${GROUPS[q.type].map(() => '?').join(',')})`); p.push(...GROUPS[q.type]); }
    else { const all = Object.values(GROUPS).flat(); w.push(`f.extension not in (${all.map(() => '?').join(',')})`); p.push(...all); }
  }
  if (q.category) { w.push('f.category_id=?'); p.push(+q.category); }
  if (q.featured === '1') w.push('f.is_featured=1');
  const order = { oldest: 'f.created_at asc', downloads: 'f.download_count desc', name: 'f.name collate nocase asc' }[q.sort] || 'f.created_at desc, f.id desc';
  const limit = Math.min(+q.limit || 24, 100), page = Math.max(+q.page || 1, 1);
  const from = `from files f left join categories c on c.id=f.category_id ${w.length ? 'where ' + w.join(' and ') : ''}`;
  const total = db.prepare(`select count(*) n ${from}`).get(...p).n;
  const rows = db.prepare(`select f.*, c.name category ${from} order by ${order} limit ? offset ?`).all(...p, limit, (page - 1) * limit);
  return { files: rows.map(pub), total, page, pages: Math.ceil(total / limit) };
}
const getFile = (id, admin) => db.prepare(`select f.*, c.name category from files f left join categories c on c.id=f.category_id where f.id=? ${admin ? '' : 'and f.is_published=1'}`).get(id);

// ---------- Public API ----------
app.get('/api/settings', (q, res) => { const s = settings(); res.json({ website_name: s.website_name, accent: s.accent }); });
app.get('/api/files', (req, res) => res.json(listFiles(req.query, false)));
app.get('/api/files/:id', (req, res) => { const f = getFile(+req.params.id); f ? res.json(pub(f)) : err(res, 404, 'File not found.'); });
app.get('/api/categories', (req, res) => res.json(db.prepare(`select c.*, (select count(*) from files f where f.category_id=c.id and f.is_published=1) file_count from categories c ${req.query.all && req.session.admin ? '' : 'where is_visible=1'} order by c.id`).all()));
app.get('/api/stats', (req, res) => {
  const ex = db.prepare('select extension e, count(*) n from files where is_published=1 group by extension').all();
  const by = g => ex.filter(x => grp(x.e) === g).reduce((a, x) => a + x.n, 0);
  res.json({ total_files: ex.reduce((a, x) => a + x.n, 0), applications: by('apps'), images: by('images'), videos: by('videos'), documents: by('documents'), total_downloads: db.prepare('select coalesce(sum(download_count),0) n from files where is_published=1').get().n });
});
function send(req, res, inline) {
  const f = getFile(+req.params.id, !!req.session.admin);
  const fp = f && path.join(UP, f.stored_filename);
  if (!f || !fs.existsSync(fp)) return err(res, 404, 'This file is no longer available.');
  if (inline && !INLINE.test(f.mime_type)) return err(res, 415, 'No preview for this file type.');
  if (!inline) db.prepare('update files set download_count=download_count+1 where id=?').run(f.id);
  res.set('Content-Type', f.mime_type);
  if (inline) { res.set('Content-Security-Policy', "sandbox; default-src 'none'"); res.set('Content-Disposition', 'inline'); res.sendFile(fp); }
  else res.download(fp, f.original_filename);
}
app.get('/api/files/:id/download', (req, res) => send(req, res, false));
app.get('/api/files/:id/preview', (req, res) => send(req, res, true));
app.get('/api/files/:id/thumb', wrap(async (req, res) => {
  const f = getFile(+req.params.id, !!req.session.admin);
  const p = f && f.thumbnail_path && path.join(TH, f.thumbnail_path);
  if (!p || !fs.existsSync(p)) return err(res, 404, 'No thumbnail.');
  const det = await FileType.fromFile(p);
  res.set({ 'Content-Type': det ? det.mime : 'image/png', 'Cache-Control': 'public, max-age=3600' });
  fs.createReadStream(p).pipe(res);
}));

// ---------- Admin API ----------
app.post('/api/admin/login', rateLimit({ windowMs: 15 * 60e3, max: 10, standardHeaders: true, message: { error: 'Too many attempts. Try again in 15 minutes.' } }), (req, res) => {
  const ok = typeof req.body.password === 'string' && bcrypt.compareSync(req.body.password, db.prepare('select password_hash h from admin').get().h);
  if (!ok) return err(res, 401, 'Incorrect password.');
  req.session.regenerate(e => {
    if (e) return err(res, 500, 'Session error.');
    req.session.admin = true; req.session.csrf = crypto.randomBytes(24).toString('hex');
    res.json({ ok: true, csrf: req.session.csrf });
  });
});
app.post('/api/admin/logout', auth, (req, res) => req.session.destroy(() => res.clearCookie('o7.sid').json({ ok: true })));
app.get('/api/admin/me', (req, res) => req.session.admin ? res.json({ admin: true, csrf: req.session.csrf }) : err(res, 401, 'Not logged in.'));
app.get('/api/admin/files', auth, (req, res) => res.json(listFiles(req.query, true)));

app.post('/api/admin/upload', auth, (req, res, next) => store(req, res, e => e ? next(e) : next()), wrap(async (req, res) => {
  const files = (req.files && req.files.files) || [], th = req.files && req.files.thumbnail && req.files.thumbnail[0];
  const cleanup = () => { files.forEach(f => rm(f.path)); th && rm(th.path); };
  if (!files.length) { cleanup(); return err(res, 400, 'Select at least one file.'); }
  const max = settings().max_file_size, b = req.body, out = [];
  try {
    if (th) await validateThumb(th);
    for (const f of files) {
      const { ext, mime } = await validateFile(f, max);
      let cat = +b.category_id || (db.prepare('select id from categories where name=?').get(CAT_BY_GROUP[grp(ext)]) || {}).id || null;
      const orig = clean(f.originalname), nm = (files.length === 1 && b.name && b.name.trim()) || orig.replace(/\.[^.]+$/, '');
      const r = db.prepare('insert into files(name,original_filename,stored_filename,description,extension,mime_type,file_size,category_id,thumbnail_path,is_featured,is_published) values(?,?,?,?,?,?,?,?,?,?,?)')
        .run(nm.slice(0, 200), orig, f.filename, String(b.description || '').slice(0, 2000), ext, mime, f.size, cat, th && files.length === 1 ? th.filename : null, b.is_featured === '1' ? 1 : 0, b.is_published === '0' ? 0 : 1);
      out.push(r.lastInsertRowid);
    }
  } catch (e) { cleanup(); out.forEach(id => { const r = getFile(id, true); r && rm(path.join(UP, r.stored_filename)); db.prepare('delete from files where id=?').run(id); }); return err(res, 400, e.message); }
  if (th && files.length > 1) rm(th.path);
  res.status(201).json({ ok: true, ids: out });
}));
app.put('/api/admin/files/:id', auth, (req, res, next) => store(req, res, e => e ? next(e) : next()), wrap(async (req, res) => {
  const f = getFile(+req.params.id, true), th = req.files && req.files.thumbnail && req.files.thumbnail[0];
  if (!f) { th && rm(th.path); return err(res, 404, 'File not found.'); }
  const b = req.body;
  try { if (th) await validateThumb(th); } catch (e) { rm(th.path); return err(res, 400, e.message); }
  if (th && f.thumbnail_path) rm(path.join(TH, f.thumbnail_path));
  const v = (k, d) => b[k] === undefined ? d : b[k];
  db.prepare("update files set name=?,description=?,category_id=?,is_featured=?,is_published=?,thumbnail_path=?,updated_at=CURRENT_TIMESTAMP where id=?")
    .run(String(v('name', f.name)).trim().slice(0, 200) || f.name, String(v('description', f.description)).slice(0, 2000), +v('category_id', f.category_id) || null, +(v('is_featured', f.is_featured) === true || v('is_featured', f.is_featured) == 1), +(v('is_published', f.is_published) === true || v('is_published', f.is_published) == 1), th ? th.filename : f.thumbnail_path, f.id);
  res.json({ ok: true });
}));
app.delete('/api/admin/files/:id', auth, (req, res) => {
  const f = getFile(+req.params.id, true); if (!f) return err(res, 404, 'File not found.');
  rm(path.join(UP, f.stored_filename)); f.thumbnail_path && rm(path.join(TH, f.thumbnail_path));
  db.prepare('delete from files where id=?').run(f.id); res.json({ ok: true });
});
const catBody = b => [String(b.name || '').trim().slice(0, 60), String(b.description || '').slice(0, 300), String(b.icon || '📁').slice(0, 8), b.is_visible === false || b.is_visible === 0 ? 0 : 1];
app.post('/api/admin/categories', auth, (req, res) => {
  const c = catBody(req.body); if (!c[0]) return err(res, 400, 'Category name is required.');
  try { res.status(201).json({ id: db.prepare('insert into categories(name,description,icon,is_visible) values(?,?,?,?)').run(...c).lastInsertRowid }); } catch (e) { err(res, 409, 'A category with that name already exists.'); }
});
app.put('/api/admin/categories/:id', auth, (req, res) => {
  const c = catBody(req.body); if (!c[0]) return err(res, 400, 'Category name is required.');
  try { db.prepare('update categories set name=?,description=?,icon=?,is_visible=? where id=?').run(...c, +req.params.id); res.json({ ok: true }); } catch (e) { err(res, 409, 'A category with that name already exists.'); }
});
app.delete('/api/admin/categories/:id', auth, (req, res) => {
  const other = db.prepare("select id from categories where name='Other Files'").get();
  if (other && other.id === +req.params.id) return err(res, 400, 'Other Files is the fallback category and cannot be deleted.');
  db.prepare('update files set category_id=? where category_id=?').run(other ? other.id : null, +req.params.id);
  db.prepare('delete from categories where id=?').run(+req.params.id); res.json({ ok: true });
});
app.post('/api/admin/password', auth, (req, res) => {
  const { current, next } = req.body;
  if (typeof next !== 'string' || next.length < 8) return err(res, 400, 'New password must be at least 8 characters.');
  if (!bcrypt.compareSync(String(current || ''), db.prepare('select password_hash h from admin').get().h)) return err(res, 401, 'Current password is incorrect.');
  db.prepare('update admin set password_hash=?,updated_at=CURRENT_TIMESTAMP').run(bcrypt.hashSync(next, 12)); res.json({ ok: true });
});
app.put('/api/admin/settings', auth, (req, res) => {
  const s = settings(), b = req.body, mb = +b.max_file_mb;
  const accent = /^#[0-9a-f]{6}$/i.test(b.accent) ? b.accent : s.accent;
  const max = mb > 0 ? Math.min(mb * 1048576, HARD_MAX) : s.max_file_size;
  db.prepare('update settings set website_name=?,max_file_size=?,accent=?,updated_at=CURRENT_TIMESTAMP where id=1').run(String(b.website_name || s.website_name).trim().slice(0, 40), max, accent);
  res.json({ ok: true });
});
app.get('/api/admin/analytics', auth, (req, res) => {
  const s = db.prepare('select count(*) files, coalesce(sum(file_size),0) bytes, coalesce(sum(download_count),0) downloads from files').get();
  const ex = db.prepare('select extension e,count(*) n,sum(file_size) b from files group by extension').all(), by = {};
  ex.forEach(x => { const g = grp(x.e); by[g] = by[g] || { count: 0, bytes: 0 }; by[g].count += x.n; by[g].bytes += x.b; });
  res.json({ ...s, by_group: by, recent: db.prepare('select id,name,created_at,file_size from files order by id desc limit 5').all(), top: db.prepare('select id,name,download_count from files order by download_count desc limit 5').all(), max_file_size: settings().max_file_size, website_name: settings().website_name, accent: settings().accent });
});
app.get('/api/admin/storage', auth, (req, res) => res.json({ used: db.prepare('select coalesce(sum(file_size),0) n from files').get().n, max_file_size: settings().max_file_size }));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.use('/api', (req, res) => err(res, 404, 'Not found.'));
app.use((e, req, res, next) => {
  if (e instanceof multer.MulterError) return err(res, 413, e.code === 'LIMIT_FILE_SIZE' ? 'File exceeds the maximum upload size.' : e.message);
  console.error(e); err(res, 500, 'Server error.');
});
app.listen(PORT, () => console.log(`O7 running on http://localhost:${PORT}`));
