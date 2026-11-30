import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { google } from 'googleapis';
import { DatabaseSync } from 'node:sqlite';
import { createMediaToken, createSessionToken, verifyMediaToken, verifySessionToken } from './app-auth.js';
import { getAuthorizedVideoSource } from './video-url.js';
import { isYoutubeCaptionAlreadyExists, uploadYoutubeCaptionTrack } from './youtube-captions.js';
import { resolveClipYoutubeChannelId, resolveDefaultYoutubeChannelId, youtubeChannelSummary } from './youtube-accounts.js';

const app = express();
app.set('trust proxy', 1);
const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || '0.0.0.0';
const isLanHost = !['0.0.0.0', '127.0.0.1', '::1'].includes(host);
const root = process.cwd();
const sessionSecret = process.env.SESSION_SECRET || (process.env.NODE_ENV === 'production' ? '' : crypto.randomBytes(32).toString('hex'));
const wingetFfmpegRoot = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
if (fs.existsSync(wingetFfmpegRoot)) {
  const bin = fs.readdirSync(wingetFfmpegRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.toLowerCase().startsWith('gyan.ffmpeg'))
    .map(entry => path.join(wingetFfmpegRoot, entry.name))
    .map(packageDir => {
      const nested = fs.readdirSync(packageDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.toLowerCase().startsWith('ffmpeg-'))
        .map(entry => path.join(packageDir, entry.name, 'bin'));
      return nested[0];
    })
    .find(Boolean);
  if (bin) process.env.PATH = `${bin};${process.env.PATH || ''}`;
}
const dataDir = path.join(root, 'storage');
for (const dir of ['original', 'clips', 'thumbnails', 'exports', 'templates', 'uploads', 'models']) fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
fs.mkdirSync(path.join(root, 'logs'), { recursive: true });

const db = new DatabaseSync(path.join(root, 'chronicai.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,title TEXT,status TEXT,source TEXT,error TEXT,created_at TEXT,progress REAL DEFAULT 0,downloaded_bytes INTEGER DEFAULT 0,total_bytes INTEGER DEFAULT 0,download_speed REAL DEFAULT 0,file_path TEXT,template_id TEXT);
CREATE TABLE IF NOT EXISTS clips(id TEXT PRIMARY KEY,job_id TEXT,title TEXT,description TEXT,caption TEXT,hashtags TEXT,transcript TEXT,duration REAL,path TEXT,approved INTEGER DEFAULT 0,uploaded INTEGER DEFAULT 0,created_at TEXT,template_id TEXT,youtube_channel_id TEXT,caption_path TEXT,caption_language TEXT);
CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY,name TEXT,settings TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY,clip_id TEXT,youtube_id TEXT,status TEXT,error TEXT,created_at TEXT,caption_status TEXT,caption_error TEXT,caption_id TEXT);
CREATE TABLE IF NOT EXISTS clip_edits(id TEXT PRIMARY KEY,clip_id TEXT,status TEXT,error TEXT,output_path TEXT,settings TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT);
`);
const jobColumns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map(column => column.name));
for (const [name, type] of [['progress', 'REAL DEFAULT 0'], ['downloaded_bytes', 'INTEGER DEFAULT 0'], ['total_bytes', 'INTEGER DEFAULT 0'], ['download_speed', 'REAL DEFAULT 0'], ['file_path', 'TEXT'], ['template_id', 'TEXT']]) {
  if (!jobColumns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
}
const clipColumns = new Set(db.prepare('PRAGMA table_info(clips)').all().map(column => column.name));
for (const name of ['template_id', 'youtube_channel_id', 'caption_path', 'caption_language']) {
  if (!clipColumns.has(name)) db.exec(`ALTER TABLE clips ADD COLUMN ${name} TEXT`);
}
const uploadColumns = new Set(db.prepare('PRAGMA table_info(uploads)').all().map(column => column.name));
for (const name of ['caption_status', 'caption_error', 'caption_id']) {
  if (!uploadColumns.has(name)) db.exec(`ALTER TABLE uploads ADD COLUMN ${name} TEXT`);
}
db.prepare("UPDATE uploads SET caption_status='unavailable',caption_error='This video was uploaded before YouTube caption-track support was added.' WHERE status='uploaded' AND caption_status IS NULL").run();
const templateCount = db.prepare('SELECT COUNT(*) AS count FROM templates').get().count;
if (!templateCount) {
  db.prepare('INSERT INTO templates(id,name,settings,created_at) VALUES(?,?,?,?)').run('default', 'Cinematic Vertical', JSON.stringify({aspectRatio:'9:16',zoom:1.12,captionsEnabled:true,youtubeCaptionsEnabled:true,captionColor:'#FFFFFF',captionFontSize:36,captionPosition:'bottom',captionLanguage:'en'}), new Date().toISOString());
}
db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run('default_template_id', 'default');

app.use(helmet({
  crossOriginResourcePolicy: false,
  ...(isLanHost ? {
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } },
    hsts: false
  } : {})
}));
const configuredFrontend = process.env.FRONTEND_URL || 'http://localhost:5173';
const defaultYoutubeRedirectUri = process.env.NODE_ENV === 'production' ? '' : 'http://localhost:4000/api/youtube/callback';
app.use(cors({
  origin(origin, callback) {
    const isLocalDevOrigin = /^https?:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin || '');
    callback(null, !origin || origin === configuredFrontend || isLocalDevOrigin);
  }
}));
app.use(express.json({ limit: '2mb' }));
app.use(rateLimit({ windowMs: 60_000, max: 1000 }));
app.use('/api', rateLimit({
  windowMs: 60_000,
  max: 200,
  skip: req => ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
}));

const appGoogleAuth = new google.auth.OAuth2();
function allowedAppEmails() {
  return new Set((process.env.APP_ALLOWED_EMAILS || '').split(',').map(email => email.trim().toLowerCase()).filter(Boolean));
}

app.post('/api/auth/google', async (req, res) => {
  const clientId = process.env.APP_GOOGLE_CLIENT_ID;
  const secret = sessionSecret;
  const allowedEmails = allowedAppEmails();
  if (!clientId || !secret || !allowedEmails.size) {
    return res.status(503).json({ error: 'Google app sign-in is not configured on the video server.' });
  }
  if (typeof req.body?.credential !== 'string' || !req.body.credential) {
    return res.status(400).json({ error: 'Google sign-in credential is required.' });
  }
  try {
    const ticket = await appGoogleAuth.verifyIdToken({ idToken: req.body.credential, audience: clientId });
    const payload = ticket.getPayload();
    const email = String(payload?.email || '').toLowerCase();
    if (!payload?.email_verified || !allowedEmails.has(email)) {
      return res.status(403).json({ error: 'This Google account is not allowed to use the studio.' });
    }
    res.json({ token: createSessionToken(email, secret), email });
  } catch (error) {
    console.error('Google app sign-in failed:', error.message);
    res.status(401).json({ error: 'Google sign-in could not be verified. Please try again.' });
  }
});
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/auth/google' || req.path === '/youtube/callback') return next();
  if (process.env.NODE_ENV !== 'production' && !process.env.APP_GOOGLE_CLIENT_ID) return next();
  const bearer = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
  const email = verifySessionToken(bearer?.[1], sessionSecret);
  if (!email || !allowedAppEmails().has(email)) {
    return res.status(401).json({ error: 'Sign in with an allowed Google account to use the studio.' });
  }
  next();
});
app.use('/storage', (req, res, next) => {
  let relative;
  try {
    const requestedPath = decodeURIComponent(req.path).replace(/^[/\\]+/, '');
    const absolute = path.resolve(dataDir, requestedPath);
    relative = path.relative(dataDir, absolute);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return res.status(400).json({ error: 'Media path is invalid.' });
    }
  } catch {
    return res.status(400).json({ error: 'Media path is invalid.' });
  }
  if (!verifyMediaToken(String(req.query.access_token || ''), relative, sessionSecret)) {
    return res.status(401).json({ error: 'This media link is invalid or has expired.' });
  }
  const downloadName = typeof req.query.downloadName === 'string'
    ? req.query.downloadName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 150)
    : '';
  if (downloadName) res.attachment(downloadName);
  next();
}, express.static(dataDir));

const upload = multer({
  dest: path.join(dataDir, 'uploads'),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    const allowedTypes = ['video/mp4','video/quicktime','video/webm','video/x-matroska','application/octet-stream'];
    const allowedExtensions = /\.(mp4|mov|webm|mkv)$/i;
    cb(null, allowedTypes.includes(file.mimetype) && allowedExtensions.test(file.originalname));
  }
});

function logError(jobId, message) {
  fs.appendFileSync(path.join(root, 'logs', 'app.log'), `${new Date().toISOString()} ${jobId} ${message}\n`);
}

function youtubeUploadError(error) {
  const message = String(error?.message || '');
  if (/exceeded the number of videos|uploadLimitExceeded|quotaExceeded|quota/i.test(message)) {
    return 'YouTube upload quota exceeded. Wait for the daily quota to reset, or request a quota increase in Google Cloud Console.';
  }
  return null;
}

function youtubeCaptionUploadError(error) {
  const message = String(error?.message || 'YouTube could not accept the subtitle file.');
  if (/quotaExceeded|quota/i.test(message)) {
    return 'YouTube caption-upload quota exceeded. Wait for the daily quota to reset, then retry captions.';
  }
  if (Number(error?.code || error?.response?.status) === 403 || /insufficient.*scope|insufficient.*permission/i.test(message)) {
    return 'Google denied permission to add a caption track. Reconnect this YouTube channel and approve the captions permission, then retry captions.';
  }
  return message;
}

function defaultTemplateId() {
  return db.prepare('SELECT value FROM settings WHERE key=?').get('default_template_id')?.value || 'default';
}

function findTemplate(id) {
  const row = db.prepare('SELECT id,name,settings FROM templates WHERE id=?').get(id);
  return row ? { ...row, settings: JSON.parse(row.settings || '{}') } : null;
}

function resolveTemplate(id) {
  return findTemplate(id || defaultTemplateId());
}

function validateTemplateSettings(input = {}) {
  const aspectRatio = input.aspectRatio || '9:16';
  const zoom = input.zoom === undefined ? 1.12 : Number(input.zoom);
  const captionsEnabled = input.captionsEnabled !== false;
  const youtubeCaptionsEnabled = input.youtubeCaptionsEnabled !== false;
  const captionColor = input.captionColor || '#FFFFFF';
  const captionFontSize = input.captionFontSize === undefined ? 36 : Number(input.captionFontSize);
  const captionPosition = input.captionPosition || 'bottom';
  const captionLanguage = input.captionLanguage || 'en';
  if (!['9:16', '1:1', '16:9'].includes(aspectRatio)) return { error: 'Aspect ratio must be 9:16, 1:1, or 16:9.' };
  if (!Number.isFinite(zoom) || zoom < 1 || zoom > 1.3) return { error: 'Zoom must be between 1.00 and 1.30.' };
  if (!/^#[0-9a-fA-F]{6}$/.test(captionColor)) return { error: 'Caption color must be a six-digit hex color.' };
  if (!Number.isInteger(captionFontSize) || captionFontSize < 24 || captionFontSize > 48) return { error: 'Caption font size must be from 24 to 48.' };
  if (!['top', 'middle', 'bottom'].includes(captionPosition)) return { error: 'Caption position must be top, middle, or bottom.' };
  if (!['en', 'bn', 'hi', 'es', 'pt', 'fr', 'ar'].includes(captionLanguage)) return { error: 'Choose a supported caption track language.' };
  return { settings: { aspectRatio, zoom, captionsEnabled, youtubeCaptionsEnabled, captionColor, captionFontSize, captionPosition, captionLanguage } };
}

function runPipeline(jobId, inputPath, title = 'Imported video', template = resolveTemplate()) {
  db.prepare('UPDATE jobs SET status=?, title=?, progress=0 WHERE id=?').run('processing', title, jobId);
  const python = process.env.PYTHON_EXECUTABLE || 'python';
  const script = path.join(root, 'python_engine', 'pipeline.py');
  const proc = spawn(python, [script, '--job-id', jobId, '--input', inputPath, '--output', path.join(dataDir, 'clips'), '--groq-key', process.env.GROQ_API_KEY || '', '--groq-model', process.env.GROQ_MODEL || 'llama-3.3-70b-versatile', '--template-json', JSON.stringify(template?.settings || {}), '--whisper-model', process.env.WHISPER_MODEL || 'base', '--model-dir', path.join(dataDir, 'models')], { cwd: root });
  let output = '';
  let pipelineError = '';
  proc.stdout.on('data', chunk => { output += chunk.toString(); });
  proc.stderr.on('data', chunk => {
    const text = chunk.toString();
    pipelineError += text;
    logError(jobId, text.trim());
  });
  proc.on('close', code => {
    if (code !== 0) {
      const details = pipelineError.trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 300);
      db.prepare('UPDATE jobs SET status=?,error=? WHERE id=?').run('failed', details ? `Video pipeline failed: ${details}` : 'Video pipeline failed. Check logs for details.', jobId);
      return;
    }
    try {
      const result = JSON.parse(output.trim().split('\n').filter(Boolean).at(-1));
      for (const clip of result.clips || []) {
        db.prepare('INSERT INTO clips(id,job_id,title,description,caption,hashtags,transcript,duration,path,created_at,template_id,caption_path,caption_language) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(crypto.randomUUID(), jobId, clip.title || 'AI Short', clip.description || '', clip.caption || '', JSON.stringify(clip.hashtags || []), clip.transcript || '', clip.duration || 15, clip.path, new Date().toISOString(), template?.id || null, clip.captionPath || null, clip.captionLanguage || template?.settings?.captionLanguage || 'en');
      }
      const warning = pipelineError.split(/\r?\n/).find(line => line.startsWith('WARNING:'))?.replace(/^WARNING:\s*/, '').slice(0, 300) || null;
      db.prepare('UPDATE jobs SET status=?,progress=100,error=? WHERE id=?').run('completed', warning, jobId);
    } catch (error) {
      logError(jobId, error.message);
      db.prepare('UPDATE jobs SET status=?,error=? WHERE id=?').run('failed', 'Invalid pipeline output', jobId);
    }
  });
}

app.get('/api/dashboard', (req, res) => {
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  res.json({
    imported: count('jobs'), clips: count('clips'),
    approved: db.prepare('SELECT COUNT(*) AS n FROM clips WHERE approved=1').get().n,
    uploaded: db.prepare('SELECT COUNT(*) AS n FROM clips WHERE uploaded=1').get().n,
    failed: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='failed'").get().n
  });
});

app.get('/api/jobs', (req, res) => {
  res.json(db.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all());
});

app.get('/api/jobs/:id', (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  res.json(job);
});

app.post('/api/jobs/:id/retry', (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found.' });
  if (job.status !== 'failed') return res.status(409).json({ error: 'Only failed video jobs can be retried.' });
  if (job.total_bytes > 0 && job.downloaded_bytes < job.total_bytes) {
    return res.status(409).json({ error: 'The source download was incomplete. Import the video again to retry.' });
  }
  const validation = resolveTemplate(req.body?.templateId);
  if (!validation) return res.status(400).json({ error: 'Selected template was not found.' });

  const sourcePath = path.resolve(root, job.file_path || '');
  const relative = path.relative(path.resolve(dataDir, 'original'), sourcePath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return res.status(400).json({ error: 'Source video path is invalid.' });
  }
  if (!fs.existsSync(sourcePath)) return res.status(404).json({ error: 'Downloaded source video is missing. Import it again.' });

  db.prepare('UPDATE jobs SET status=?,error=NULL,progress=0 WHERE id=?').run('queued', job.id);
  res.status(202).json({ ok: true, jobId: job.id });
  runPipeline(job.id, sourcePath, job.title, validation);
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = db.prepare('SELECT title,file_path FROM jobs WHERE id=?').get(req.params.id);
  if (!job?.file_path) return res.status(404).json({ error: 'Imported source video not found.' });
  const absolute = path.resolve(root, job.file_path);
  const relative = path.relative(path.resolve(dataDir, 'original'), absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return res.status(400).json({ error: 'Source video path is invalid.' });
  }
  if (!fs.existsSync(absolute)) return res.status(404).json({ error: 'Source video file is missing.' });
  const filename = `${String(job.title || 'source-video').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')}.mp4`;
  res.download(absolute, filename);
});

app.get('/api/media-url', (req, res) => {
  if (typeof req.query.path !== 'string' || !req.query.path) return res.status(400).json({ error: 'Media path is required.' });
  const absolute = path.resolve(root, req.query.path);
  const relative = path.relative(dataDir, absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return res.status(400).json({ error: 'Media path is invalid.' });
  }
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return res.status(404).json({ error: 'Media file is missing.' });
  const encodedPath = relative.split(path.sep).map(encodeURIComponent).join('/');
  const params = new URLSearchParams({ access_token: createMediaToken(relative, sessionSecret) });
  if (typeof req.query.downloadName === 'string' && req.query.downloadName) {
    params.set('downloadName', req.query.downloadName.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').slice(0, 150));
  }
  res.json({ url: `/storage/${encodedPath}?${params.toString()}` });
});

app.get('/api/clips', (req, res) => {
  res.json(db.prepare(`
    SELECT clips.*,
      (SELECT youtube_id FROM uploads WHERE clip_id=clips.id AND status='uploaded' ORDER BY created_at DESC LIMIT 1) AS youtube_id,
      (SELECT caption_status FROM uploads WHERE clip_id=clips.id AND status='uploaded' ORDER BY created_at DESC LIMIT 1) AS caption_status,
      (SELECT caption_error FROM uploads WHERE clip_id=clips.id AND status='uploaded' ORDER BY created_at DESC LIMIT 1) AS caption_error
    FROM clips ORDER BY created_at DESC
  `).all().map(c => ({...c, hashtags: JSON.parse(c.hashtags || '[]'), approved: Boolean(c.approved), uploaded: Boolean(c.uploaded)})));
});

app.get('/api/clips/:id/download', (req, res) => {
  const clip = db.prepare('SELECT title,path FROM clips WHERE id=?').get(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip not found.' });
  const absolute = path.resolve(root, clip.path);
  const relative = path.relative(path.resolve(dataDir, 'clips'), absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return res.status(400).json({ error: 'Clip file path is invalid.' });
  }
  if (!fs.existsSync(absolute)) return res.status(404).json({ error: 'Clip video file is missing.' });
  const filename = `${String(clip.title || 'video-clip').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')}.mp4`;
  res.download(absolute, filename);
});

app.post('/api/clips/:id/edit', (req, res) => {
  const clip = db.prepare('SELECT id,path FROM clips WHERE id=?').get(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip not found.' });
  const validation = validateTemplateSettings(req.body?.settings);
  if (validation.error) return res.status(400).json({ error: validation.error });

  const clipsDirectory = path.resolve(dataDir, 'clips');
  const inputPath = path.resolve(root, clip.path);
  const relativeInput = path.relative(clipsDirectory, inputPath);
  if (!relativeInput || relativeInput === '..' || relativeInput.startsWith(`..${path.sep}`) || path.isAbsolute(relativeInput)) {
    return res.status(400).json({ error: 'Clip file path is invalid.' });
  }
  if (!fs.existsSync(inputPath)) return res.status(404).json({ error: 'Clip video file is missing.' });

  const editId = crypto.randomUUID();
  const outputPath = path.join(clipsDirectory, `${editId}.mp4`);
  const relativeOutput = path.relative(root, outputPath).split(path.sep).join('/');
  db.prepare('INSERT INTO clip_edits(id,clip_id,status,output_path,settings,created_at) VALUES(?,?,?,?,?,?)')
    .run(editId, clip.id, 'processing', relativeOutput, JSON.stringify(validation.settings), new Date().toISOString());
  res.status(202).json({ editId });

  const proc = spawn(process.env.PYTHON_EXECUTABLE || 'python', [
    path.join(root, 'python_engine', 'edit_clip.py'),
    '--input', inputPath,
    '--output', outputPath,
    '--settings-json', JSON.stringify(validation.settings)
  ], { cwd: root });
  let error = '';
  proc.stderr.on('data', chunk => { error += chunk.toString(); });
  proc.on('error', spawnError => {
    db.prepare('UPDATE clip_edits SET status=?,error=? WHERE id=?')
      .run('failed', `Could not start clip editor: ${spawnError.message}`, editId);
  });
  proc.on('close', code => {
    if (code === 0 && fs.existsSync(outputPath)) {
      db.prepare('UPDATE clips SET path=?,template_id=NULL WHERE id=?').run(relativeOutput, clip.id);
      db.prepare('UPDATE clip_edits SET status=? WHERE id=?').run('completed', editId);
      return;
    }
    if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    const message = error.trim().split(/\r?\n/).filter(Boolean).at(-1)?.slice(0, 300) || 'Clip edit failed. Check FFmpeg and server logs.';
    db.prepare('UPDATE clip_edits SET status=?,error=? WHERE id=?').run('failed', message, editId);
    logError(editId, message);
  });
});

app.get('/api/clip-edits/:id', (req, res) => {
  const edit = db.prepare('SELECT id,clip_id,status,error FROM clip_edits WHERE id=?').get(req.params.id);
  if (!edit) return res.status(404).json({ error: 'Edit job not found.' });
  res.json(edit);
});

app.post('/api/clips/:id/approve', (req, res) => {
  db.prepare('UPDATE clips SET approved=1 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.put('/api/clips/:id/title', (req, res) => {
  const clip = db.prepare('SELECT id,uploaded FROM clips WHERE id=?').get(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip not found.' });
  if (clip.uploaded) return res.status(409).json({ error: 'An uploaded clip title cannot be changed here.' });
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (!title) return res.status(400).json({ error: 'Enter a title before saving.' });
  if (title.length > 100) return res.status(400).json({ error: 'YouTube titles must be 100 characters or fewer.' });
  db.prepare('UPDATE clips SET title=? WHERE id=?').run(title, clip.id);
  res.json({ title });
});

app.put('/api/clips/:id/description', (req, res) => {
  const clip = db.prepare('SELECT id,uploaded FROM clips WHERE id=?').get(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip not found.' });
  if (clip.uploaded) return res.status(409).json({ error: 'An uploaded clip description cannot be changed here.' });
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : null;
  if (description === null) return res.status(400).json({ error: 'Description must be text.' });
  if (description.length > 5000) return res.status(400).json({ error: 'YouTube descriptions must be 5,000 characters or fewer.' });
  db.prepare('UPDATE clips SET description=? WHERE id=?').run(description, clip.id);
  res.json({ description });
});

app.delete('/api/clips/:id', (req, res) => {
  const clip = db.prepare('SELECT id,path,caption_path FROM clips WHERE id=?').get(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip not found.' });

  const clipsDirectory = path.resolve(dataDir, 'clips');
  const clipPath = path.resolve(root, clip.path);
  const relativePath = path.relative(clipsDirectory, clipPath);
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return res.status(400).json({ error: 'Clip file path is invalid; refusing to delete it.' });
  }
  const captionPath = clip.caption_path ? path.resolve(root, clip.caption_path) : null;
  const relativeCaptionPath = captionPath ? path.relative(clipsDirectory, captionPath) : null;
  if (captionPath && (!relativeCaptionPath || relativeCaptionPath === '..' || relativeCaptionPath.startsWith(`..${path.sep}`) || path.isAbsolute(relativeCaptionPath))) {
    return res.status(400).json({ error: 'Caption file path is invalid; refusing to delete it.' });
  }

  try {
    if (fs.existsSync(clipPath)) fs.unlinkSync(clipPath);
    if (captionPath && fs.existsSync(captionPath)) fs.unlinkSync(captionPath);
    db.prepare('DELETE FROM clips WHERE id=?').run(clip.id);
    res.json({ ok: true });
  } catch (error) {
    logError(clip.id, `Clip deletion failed: ${error.message}`);
    res.status(500).json({ error: 'Could not delete the clip. Check server logs and try again.' });
  }
});

app.get('/api/templates', (req, res) => {
  res.json(db.prepare('SELECT * FROM templates ORDER BY created_at DESC').all().map(t => ({...t, settings: JSON.parse(t.settings)})));
});

app.post('/api/templates', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  const validation = validateTemplateSettings(req.body.settings);
  if (!name) return res.status(400).json({ error: 'Template name is required.' });
  if (validation.error) return res.status(400).json({ error: validation.error });
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO templates(id,name,settings,created_at) VALUES(?,?,?,?)').run(id, name, JSON.stringify(validation.settings), new Date().toISOString());
  res.status(201).json({ id, name, settings: validation.settings });
});

app.put('/api/templates/:id', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  const validation = validateTemplateSettings(req.body.settings);
  if (!name) return res.status(400).json({ error: 'Template name is required.' });
  if (validation.error) return res.status(400).json({ error: validation.error });
  const result = db.prepare('UPDATE templates SET name=?,settings=? WHERE id=?')
    .run(name, JSON.stringify(validation.settings), req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Template not found.' });
  res.json({ id: req.params.id, name, settings: validation.settings });
});

app.post('/api/templates/:id/duplicate', (req, res) => {
  const original = findTemplate(req.params.id);
  if (!original) return res.status(404).json({ error: 'Template not found.' });
  const id = crypto.randomUUID();
  const name = `${original.name} copy`.slice(0, 80);
  db.prepare('INSERT INTO templates(id,name,settings,created_at) VALUES(?,?,?,?)')
    .run(id, name, JSON.stringify(original.settings), new Date().toISOString());
  res.status(201).json({ id, name, settings: original.settings });
});

app.delete('/api/templates/:id', (req, res) => {
  if (req.params.id === 'default') return res.status(400).json({ error: 'The built-in template cannot be deleted.' });
  const result = db.prepare('DELETE FROM templates WHERE id=?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'Template not found.' });
  if (defaultTemplateId() === req.params.id) {
    db.prepare('UPDATE settings SET value=? WHERE key=?').run('default', 'default_template_id');
  }
  res.json({ ok: true });
});

app.get('/api/settings', (req, res) => {
  res.json({ defaultTemplateId: defaultTemplateId() });
});

app.put('/api/settings/default-template', (req, res) => {
  const id = String(req.body.templateId || '');
  if (!findTemplate(id)) return res.status(400).json({ error: 'Choose a saved template.' });
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('default_template_id', id);
  res.json({ defaultTemplateId: id });
});

app.post('/api/assistant/chat', async (req, res) => {
  const message = typeof req.body.message === 'string' ? req.body.message.trim().slice(0, 2000) : '';
  if (!message) return res.status(400).json({ error: 'Write a question for the assistant.' });
  if (!process.env.GROQ_API_KEY) {
    return res.status(503).json({ error: 'Groq is not configured. Add GROQ_API_KEY to .env and restart the API.' });
  }

  const history = Array.isArray(req.body.history) ? req.body.history.slice(-8)
    .filter(item => item && ['user', 'model'].includes(item.role) && typeof item.text === 'string')
    .map(item => ({ role: item.role === 'model' ? 'assistant' : 'user', content: item.text.slice(0, 2000) })) : [];
  const context = {
    app: 'ChronicAI Auto Shorts Studio',
    videoJobs: db.prepare("SELECT status, error FROM jobs ORDER BY created_at DESC LIMIT 10").all(),
    counts: {
      clips: db.prepare('SELECT COUNT(*) AS count FROM clips').get().count,
      approvedClips: db.prepare('SELECT COUNT(*) AS count FROM clips WHERE approved=1').get().count,
      uploadedClips: db.prepare('SELECT COUNT(*) AS count FROM clips WHERE uploaded=1').get().count
    },
    configuration: {
      groqConfigured: Boolean(process.env.GROQ_API_KEY),
      youtubeClientConfigured: Boolean(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET),
      youtubeRedirectUri: process.env.YOUTUBE_REDIRECT_URI || defaultYoutubeRedirectUri,
      youtubeConnected: Boolean(youtubeTokens?.refresh_token)
    }
  };
  const model = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
  const messages = [
    { role: 'system', content: `You are the troubleshooting assistant inside ChronicAI Auto Shorts Studio. Help the user solve app, video processing, Groq, and YouTube OAuth/upload problems. Reply in the language the user uses (Bengali/Banglish when appropriate), with short, numbered steps. Be honest about limitations; never claim an action was completed unless the app context proves it. Never request or reveal API keys, OAuth secrets, access tokens, or passwords. Use the current app status below as factual context. If diagnosing OAuth redirect_uri_mismatch, compare the exact configured redirect URI and explain that it must be added under Authorized redirect URIs in the Google Cloud OAuth Web application client.\n\nCurrent app status (contains no credentials): ${JSON.stringify(context)}` },
    ...history,
    { role: 'user', content: message }
  ];

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.GROQ_API_KEY}`
      },
      body: JSON.stringify({ model, messages, temperature: 0.3, max_tokens: 700 }),
      signal: AbortSignal.timeout(30000)
    });
    const data = await response.json();
    if (!response.ok) {
      const status = response.status === 401 || response.status === 403 ? 'Groq rejected the API key or its permissions. Check GROQ_API_KEY in .env.' :
        response.status === 429 ? 'Groq rate limit reached. Wait briefly and try again.' :
          'Groq could not answer right now. Check the model name and API status, then try again.';
      return res.status(502).json({ error: status });
    }
    const answer = data.choices?.[0]?.message?.content?.trim();
    if (!answer) return res.status(502).json({ error: 'Groq returned an empty answer. Please rephrase your question and try again.' });
    res.json({ answer });
  } catch (error) {
    const message = error.name === 'TimeoutError' ? 'Groq took too long to respond. Try again in a moment.' : 'Could not reach Groq. Check your internet connection and try again.';
    res.status(502).json({ error: message });
  }
});

app.post('/api/import/url', async (req, res) => {
  const { url } = req.body;
  const source = getAuthorizedVideoSource(url);
  if (!source) return res.status(400).json({ error: 'Enter a supported public Facebook, Instagram, or YouTube video URL.' });
  const template = resolveTemplate(req.body.templateId);
  if (!template) return res.status(400).json({ error: 'Selected template was not found. Choose a saved template and try again.' });
  const id = crypto.randomUUID();
  const output = path.join(dataDir, 'original', `${id}.mp4`);
  const relativeOutput = path.relative(root, output).split(path.sep).join('/');
  const title = `${source} import`;
  db.prepare('INSERT INTO jobs(id,title,status,source,created_at,file_path,template_id) VALUES(?,?,?,?,?,?,?)').run(id, title, 'importing', url, new Date().toISOString(), relativeOutput, template.id);
  res.status(202).json({ ok: true, jobId: id });

  db.prepare('UPDATE jobs SET status=? WHERE id=?').run('downloading', id);
  const proc = spawn(process.env.PYTHON_EXECUTABLE || 'python', [path.join(root, 'python_engine', 'video_import.py'), '--url', url, '--output', output], { cwd: root });
  let error = '';
  let stdoutBuffer = '';
  proc.stdout.on('data', chunk => {
    stdoutBuffer += chunk.toString();
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() || '';
    for (const line of lines) {
      const match = line.match(/^CHRONICAI_PROGRESS:([^:]+):([^:]+):([^:]+):([^:]+)$/);
      if (!match) continue;
      const downloaded = Number(match[1]) || 0;
      const total = Number(match[2]) || Number(match[3]) || 0;
      const speed = Number(match[4]) || 0;
      const progress = total > 0 ? Math.min(99, downloaded / total * 100) : 0;
      db.prepare('UPDATE jobs SET progress=?,downloaded_bytes=?,total_bytes=?,download_speed=? WHERE id=?')
        .run(progress, downloaded, total, speed, id);
    }
  });
  proc.stderr.on('data', c => { error += c.toString(); });
  proc.on('close', code => {
    if (code === 0 && fs.existsSync(output)) {
      db.prepare('UPDATE jobs SET progress=100 WHERE id=?').run(id);
      runPipeline(id, output, title, template);
    }
    else {
      const detail = error.trim().split(/\r?\n/).filter(Boolean).at(-1)?.replace(/^ERROR:\s*/, '').slice(0, 300);
      const message = detail
        ? `Video could not be retrieved: ${detail}`
        : 'Video could not be retrieved. Check that the URL is public and try again.';
      db.prepare('UPDATE jobs SET status=?,error=? WHERE id=?').run('failed', message, id);
      logError(id, message);
    }
  });
});

app.post('/api/import/upload', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'A valid MP4, MOV, WebM, or MKV video is required.' });
  const template = resolveTemplate(req.body.templateId);
  if (!template) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Selected template was not found. Choose a saved template and try again.' });
  }
  const id = crypto.randomUUID();
  const extension = path.extname(req.file.originalname).toLowerCase();
  const originalPath = path.join(dataDir, 'original', `${id}${extension}`);
  const relativePath = path.relative(root, originalPath).split(path.sep).join('/');
  fs.renameSync(req.file.path, originalPath);
  db.prepare('INSERT INTO jobs(id,title,status,source,created_at,file_path,template_id) VALUES(?,?,?,?,?,?,?)').run(id, req.file.originalname, 'queued', 'local upload', new Date().toISOString(), relativePath, template.id);
  res.status(202).json({ ok: true, jobId: id });
  runPipeline(id, originalPath, req.file.originalname, template);
});

const youtubeAccounts = new Map();
const pendingYouTubeOAuth = new Map();
function youtubeClient() {
  return new google.auth.OAuth2(process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET, process.env.YOUTUBE_REDIRECT_URI);
}
function savedYoutubeChannelId() {
  return db.prepare('SELECT value FROM settings WHERE key=?').get('default_youtube_channel_id')?.value || null;
}
function defaultYoutubeChannelId() {
  return resolveDefaultYoutubeChannelId(youtubeAccounts, savedYoutubeChannelId());
}
function saveDefaultYoutubeChannelId(channelId) {
  db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('default_youtube_channel_id', channelId);
}
app.get('/api/youtube/status', (req, res) => {
  const accounts = [...youtubeAccounts.values()].map(({ id, title, customUrl }) => ({ id, title, customUrl }));
  res.json({
    connected: accounts.length > 0,
    configured: Boolean(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET && process.env.YOUTUBE_REDIRECT_URI),
    redirectUri: process.env.YOUTUBE_REDIRECT_URI || defaultYoutubeRedirectUri,
    accounts,
    defaultChannelId: defaultYoutubeChannelId()
  });
});
app.post('/api/youtube/auth', (req, res) => {
  if (!process.env.YOUTUBE_CLIENT_ID || !process.env.YOUTUBE_CLIENT_SECRET || !process.env.YOUTUBE_REDIRECT_URI) {
    return res.status(400).json({ error: 'Set YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, and YOUTUBE_REDIRECT_URI in .env.' });
  }
  const configuredFrontend = new URL(process.env.FRONTEND_URL || 'http://localhost:5173');
  let frontendOrigin = configuredFrontend.origin;
  try {
    const requestedOrigin = new URL(String(req.body?.frontendOrigin || configuredFrontend.origin)).origin;
    if (/^https?:\/\/(localhost|127\.0\.0\.1):\d+$/.test(requestedOrigin) || requestedOrigin === configuredFrontend.origin) {
      frontendOrigin = requestedOrigin;
    }
  } catch {
    return res.status(400).json({ error: 'Invalid frontend origin.' });
  }
  for (const [state, pending] of pendingYouTubeOAuth) {
    if (Date.now() - pending.createdAt > 10 * 60 * 1000) pendingYouTubeOAuth.delete(state);
  }
  const state = crypto.randomBytes(32).toString('hex');
  pendingYouTubeOAuth.set(state, { frontendOrigin, createdAt: Date.now() });
  const auth = youtubeClient();
  res.json({ url: auth.generateAuthUrl({ access_type: 'offline', prompt:'select_account consent', state, scope: ['https://www.googleapis.com/auth/youtube.upload','https://www.googleapis.com/auth/youtube.force-ssl'] }) });
});
app.get('/api/youtube/callback', async (req, res) => {
  const pending = pendingYouTubeOAuth.get(String(req.query.state || ''));
  if (!pending || !req.query.code) return res.status(400).send('YouTube authorization expired or was not started by this app. Please connect again.');
  pendingYouTubeOAuth.delete(String(req.query.state));
  try {
    const auth = youtubeClient();
    const { tokens } = await auth.getToken(req.query.code);
    if (!tokens.refresh_token) {
      return res.status(400).send('Google did not provide a refresh token. Revoke this app in your Google Account permissions, then connect again.');
    }
    auth.setCredentials(tokens);
    const channelResponse = await google.youtube({ version:'v3', auth }).channels.list({ part:['snippet'], mine:true, maxResults:50 });
    const channel = youtubeChannelSummary(channelResponse.data.items?.[0]);
    if (!channel) {
      return res.status(400).send('No YouTube channel was found for this Google account. Choose a Google account with a YouTube channel and try again.');
    }
    youtubeAccounts.set(channel.id, { ...channel, tokens });
    if (!youtubeAccounts.has(savedYoutubeChannelId())) saveDefaultYoutubeChannelId(channel.id);
    res.redirect(`${pending.frontendOrigin}/?page=youtube`);
  } catch (error) {
    console.error('YouTube authorization failed:', error.message);
    res.status(400).send('YouTube authorization failed.');
  }
});
app.put('/api/settings/default-youtube-channel', (req, res) => {
  const channelId = typeof req.body.channelId === 'string' ? req.body.channelId : '';
  if (!youtubeAccounts.has(channelId)) return res.status(400).json({ error: 'Connect the selected YouTube channel first.' });
  saveDefaultYoutubeChannelId(channelId);
  res.json({ defaultChannelId: channelId });
});
app.delete('/api/youtube/accounts/:channelId', (req, res) => {
  if (!youtubeAccounts.delete(req.params.channelId)) return res.status(404).json({ error: 'YouTube channel is not connected.' });
  db.prepare('UPDATE clips SET youtube_channel_id=NULL WHERE youtube_channel_id=?').run(req.params.channelId);
  if (savedYoutubeChannelId() === req.params.channelId) {
    const fallbackChannelId = youtubeAccounts.keys().next().value;
    if (fallbackChannelId) saveDefaultYoutubeChannelId(fallbackChannelId);
    else db.prepare('DELETE FROM settings WHERE key=?').run('default_youtube_channel_id');
  }
  res.json({ ok: true, defaultChannelId: defaultYoutubeChannelId() });
});
app.put('/api/clips/:id/youtube-channel', (req, res) => {
  const clip = db.prepare('SELECT id,uploaded FROM clips WHERE id=?').get(req.params.id);
  if (!clip) return res.status(404).json({ error: 'Clip not found.' });
  if (clip.uploaded) return res.status(409).json({ error: 'This clip has already been uploaded.' });
  const requestedChannelId = req.body?.channelId;
  if (requestedChannelId !== '' && requestedChannelId !== null && typeof requestedChannelId !== 'string') return res.status(400).json({ error: 'Channel ID must be a string or empty to use the default.' });
  const channelId = requestedChannelId || null;
  if (channelId && !youtubeAccounts.has(channelId)) return res.status(400).json({ error: 'Connect the selected YouTube channel first.' });
  db.prepare('UPDATE clips SET youtube_channel_id=? WHERE id=?').run(channelId, clip.id);
  res.json({ youtubeChannelId: channelId });
});
app.post('/api/youtube/upload/:clipId', async (req, res) => {
  const privacy = req.body.privacy || 'private';
  if (!['private', 'unlisted', 'public'].includes(privacy)) {
    return res.status(400).json({ error: 'Privacy must be private, unlisted, or public.' });
  }
  const clip = db.prepare('SELECT * FROM clips WHERE id=?').get(req.params.clipId);
  if (!clip || !clip.approved) return res.status(400).json({ error: 'Only approved clips can be uploaded.' });
  if (clip.uploaded) return res.status(409).json({ error: 'This clip has already been uploaded to YouTube.' });
  const channelId = resolveClipYoutubeChannelId(youtubeAccounts, clip.youtube_channel_id, defaultYoutubeChannelId());
  if (clip.youtube_channel_id && !channelId) {
    return res.status(400).json({ error: 'The selected YouTube channel is no longer connected. Choose another destination.' });
  }
  const account = channelId ? youtubeAccounts.get(channelId) : null;
  if (!account?.tokens?.refresh_token) return res.status(400).json({ error: 'Connect a YouTube channel first.' });
  const absolute = path.resolve(root, clip.path);
  if (!fs.existsSync(absolute)) return res.status(404).json({ error: 'Clip file is missing.' });
  const auth = youtubeClient(); auth.setCredentials(account.tokens);
  const youtube = google.youtube({ version:'v3', auth });
  let response;
  try {
    response = await youtube.videos.insert({
      part:['snippet','status'], notifySubscribers:false,
      requestBody:{ snippet:{title:clip.title.slice(0,100),description:clip.description,tags:JSON.parse(clip.hashtags || '[]')}, status:{privacyStatus:privacy,selfDeclaredMadeForKids:false} },
      media:{ body:fs.createReadStream(absolute), mimeType:'video/mp4' }
    });
  } catch (error) {
    db.prepare('INSERT INTO uploads(id,clip_id,status,error,created_at) VALUES(?,?,?,?,?)').run(crypto.randomUUID(),clip.id,'failed',error.message,new Date().toISOString());
    const detail = youtubeUploadError(error) || error.message;
    res.status(502).json({ error:'YouTube upload failed.', detail });
    return;
  }
  const youtubeId = response.data.id;
  const uploadId = crypto.randomUUID();
  db.prepare('UPDATE clips SET uploaded=1,youtube_channel_id=? WHERE id=?').run(channelId, clip.id);
  db.prepare('INSERT INTO uploads(id,clip_id,youtube_id,status,created_at,caption_status) VALUES(?,?,?,?,?,?)')
    .run(uploadId, clip.id, youtubeId, 'uploaded', new Date().toISOString(), 'pending');
  if (!clip.caption_path) {
    const captionError = 'No generated subtitle file is available. Enable YouTube caption-track generation in the template and render a new clip with speech.';
    db.prepare("UPDATE uploads SET caption_status='unavailable',caption_error=? WHERE id=?").run(captionError, uploadId);
    res.json({ ok:true, youtubeId, captionsUploaded:false, captionWarning:captionError });
    return;
  }
  try {
    const captionResponse = await uploadYoutubeCaptionTrack(youtube, {
      root,
      captionPath:clip.caption_path,
      videoId:youtubeId,
      language:clip.caption_language || 'en'
    });
    db.prepare("UPDATE uploads SET caption_status='uploaded',caption_error=NULL,caption_id=? WHERE id=?")
      .run(captionResponse.data.id || null, uploadId);
    res.json({ ok:true, youtubeId, captionsUploaded:true });
  } catch (error) {
    if (isYoutubeCaptionAlreadyExists(error)) {
      db.prepare("UPDATE uploads SET caption_status='uploaded',caption_error=NULL WHERE id=?").run(uploadId);
      res.json({ ok:true, youtubeId, captionsUploaded:true });
      return;
    }
    const captionError = youtubeCaptionUploadError(error);
    const captionStatus = /Caption file path is invalid|Generated subtitle file is missing/.test(captionError) ? 'unavailable' : 'failed';
    db.prepare('UPDATE uploads SET caption_status=?,caption_error=? WHERE id=?').run(captionStatus, captionError, uploadId);
    logError(uploadId, `Caption track upload failed: ${captionError}`);
    res.json({ ok:true, youtubeId, captionsUploaded:false, captionWarning:captionError });
  }
});

app.post('/api/youtube/captions/:clipId', async (req, res) => {
  const clip = db.prepare('SELECT * FROM clips WHERE id=?').get(req.params.clipId);
  if (!clip?.uploaded) return res.status(409).json({ error: 'Upload the video to YouTube before retrying its captions.' });
  if (!clip.caption_path) return res.status(409).json({ error: 'This clip has no saved subtitle file. Enable YouTube caption-track generation in the template and render a new clip with speech.' });
  const upload = db.prepare("SELECT id,youtube_id,caption_status FROM uploads WHERE clip_id=? AND status='uploaded' ORDER BY created_at DESC LIMIT 1").get(clip.id);
  if (!upload) return res.status(404).json({ error: 'The uploaded YouTube video record could not be found.' });
  if (upload.caption_status === 'uploaded') return res.status(409).json({ error: 'YouTube captions have already been added.' });
  const account = clip.youtube_channel_id ? youtubeAccounts.get(clip.youtube_channel_id) : null;
  if (!account?.tokens?.refresh_token) return res.status(400).json({ error: 'Reconnect the same YouTube channel and approve the captions permission before retrying.' });
  const auth = youtubeClient(); auth.setCredentials(account.tokens);
  const youtube = google.youtube({ version:'v3', auth });
  try {
    const captionResponse = await uploadYoutubeCaptionTrack(youtube, {
      root,
      captionPath:clip.caption_path,
      videoId:upload.youtube_id,
      language:clip.caption_language || 'en'
    });
    db.prepare("UPDATE uploads SET caption_status='uploaded',caption_error=NULL,caption_id=? WHERE id=?")
      .run(captionResponse.data.id || null, upload.id);
    res.json({ ok:true, youtubeId:upload.youtube_id, captionsUploaded:true });
  } catch (error) {
    if (isYoutubeCaptionAlreadyExists(error)) {
      db.prepare("UPDATE uploads SET caption_status='uploaded',caption_error=NULL WHERE id=?").run(upload.id);
      res.json({ ok:true, youtubeId:upload.youtube_id, captionsUploaded:true });
      return;
    }
    const captionError = youtubeCaptionUploadError(error);
    const captionStatus = /Caption file path is invalid|Generated subtitle file is missing/.test(captionError) ? 'unavailable' : 'failed';
    db.prepare('UPDATE uploads SET caption_status=?,caption_error=? WHERE id=?').run(captionStatus, captionError, upload.id);
    logError(upload.id, `Caption track retry failed: ${captionError}`);
    res.status(502).json({ error:'YouTube captions could not be added.', detail:captionError });
  }
});

app.get('/api/health', (req,res)=>res.json({ok:true}));
app.use(express.static(path.join(root, 'frontend', 'dist')));
app.use((err, req, res, next) => {
  logError('server', err.message);
  res.status(err.status || 500).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Video exceeds 2 GB limit.' : 'Unexpected server error.' });
});
app.listen(port, host, () => console.log(`ChronicAI API listening on http://${host}:${port}`));
if (!['0.0.0.0', '127.0.0.1', '::1'].includes(host)) {
  app.listen(port, '127.0.0.1', () => console.log(`ChronicAI OAuth callback listening on http://localhost:${port}`));
}
