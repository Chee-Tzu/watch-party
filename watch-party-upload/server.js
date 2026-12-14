// Watch Party - self-hosted synced video room (w2g-style, but for YOUR files)
// Streams only the selected file (HTTP range / HLS) - never your screen.
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MEDIA = path.join(__dirname, 'media');
const CACHE = path.join(__dirname, '.cache');
fs.mkdirSync(MEDIA, { recursive: true });
fs.mkdirSync(CACHE, { recursive: true });

function toolOk(cmd) { try { return spawnSync(cmd, ['-version'], { stdio: 'ignore' }).status === 0; } catch (e) { return false; } }
const FF = toolOk('ffmpeg') && toolOk('ffprobe');

// pick the fastest working H.264 encoder (GPU first) for converting x265/HEVC etc.
function pickEncoder() {
  if (!FF) return null;
  for (const enc of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=0.2',
      '-vf', enc === 'h264_qsv' ? 'format=nv12' : 'format=yuv420p', '-c:v', enc, '-f', 'null', '-'], { stdio: 'ignore', timeout: 15000 });
    if (r.status === 0) return enc;
  }
  return 'libx264';
}
const ENC = pickEncoder();
function videoArgs(enc) {
  const common = ['-force_key_frames', 'expr:gte(t,n_forced*6)', '-maxrate', '6M', '-bufsize', '12M'];
  if (enc === 'h264_nvenc') return ['-vf', 'format=yuv420p', '-c:v', enc, '-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0', ...common];
  if (enc === 'h264_qsv') return ['-vf', 'format=nv12', '-c:v', enc, '-preset', 'veryfast', '-global_quality', '23', ...common];
  if (enc === 'h264_amf') return ['-vf', 'format=yuv420p', '-c:v', enc, '-quality', 'speed', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '24', ...common];
  return ['-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-profile:v', 'high', ...common];
}

const VID = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi',
  '.ts', '.m2ts', '.mts', '.wmv', '.flv', '.mpg', '.mpeg', '.vob', '.3gp', '.ogv']);
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const OK_A = new Set(['aac', 'mp3', 'opus', 'vorbis']);
const OK_V = new Set(['h264', 'vp8', 'vp9', 'av1']);

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));
app.use('/hls', express.static(CACHE));

// ---------- library ----------
function library(dir = MEDIA, base = '') {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(library(path.join(dir, e.name), rel));
    else if (VID.has(path.extname(e.name).toLowerCase())) out.push(rel);
  }
  return out.sort();
}
app.get('/api/library', (req, res) => res.json({ files: library(), ffmpeg: FF }));

// ---------- room state ----------
let current = null; // selected file info
let room = { playing: false, position: 0, at: Date.now() };
const files = {};   // id -> absolute path
let job = null;     // running ffmpeg remux

const info = () => current && {
  id: current.id, rel: current.rel, mode: current.mode, status: current.status,
  message: current.message, duration: current.duration, audio: current.audio, subs: current.subs
};
const syncPayload = extra => Object.assign(
  { playing: room.playing, position: room.position, at: room.at, serverNow: Date.now() }, extra);

function probe(file) {
  return new Promise(res => {
    if (!FF) return res(null);
    execFile('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', file],
      { maxBuffer: 32e6 }, (err, out) => { if (err) return res(null); try { res(JSON.parse(out)); } catch (e) { res(null); } });
  });
}
const run = (cmd, args) => new Promise(res => {
  const p = spawn(cmd, args, { stdio: 'ignore' });
  p.on('close', c => res(c === 0)); p.on('error', () => res(false));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
function trackName(s, i, kind) {
  const t = s.tags || {};
  const lang = t.language && t.language !== 'und' ? t.language.toUpperCase() : '';
  return [lang, t.title].filter(Boolean).join(' - ') || kind + ' ' + (i + 1);
}
// robust SRT -> WebVTT: handles UTF-8/UTF-16/latin1, BOMs, messy numbering & spacing
function decodeText(input) {
  if (typeof input === 'string') return input;
  const b = input;
  if (b.length > 1 && b[0] === 0xFF && b[1] === 0xFE) return b.subarray(2).toString('utf16le');
  if (b.length > 1 && b[0] === 0xFE && b[1] === 0xFF) return Buffer.from(b.subarray(2)).swap16().toString('utf16le');
  const utf8 = b.toString('utf8');
  return utf8.includes('\uFFFD') ? b.toString('latin1') : utf8;
}
function srtToVtt(input) {
  const txt = decodeText(input).replace(/^\uFEFF/, '').replace(/\r/g, '');
  const TS = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-{1,3}>\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
  const pad = n => String(n).padStart(2, '0');
  const fmt = (h, m, sec, ms) => pad(h) + ':' + pad(m) + ':' + pad(sec) + '.' + String(ms).padEnd(3, '0').slice(0, 3);
  const out = ['WEBVTT'];
  const lines = txt.split('\n');
  let cue = null;
  const flush = () => {
    if (cue && cue.text.length) out.push(cue.time + '\n' + cue.text.join('\n'));
    cue = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = TS.exec(line);
    if (m) {
      flush();
      cue = { time: fmt(m[1], m[2], m[3], m[4]) + ' --> ' + fmt(m[5], m[6], m[7], m[8]), text: [] };
    } else if (cue) {
      const t = line.trim();
      if (t === '') { flush(); continue; }
      if (/^\d+$/.test(t) && i + 1 < lines.length && TS.test(lines[i + 1])) continue; // cue number
      cue.text.push(t);
    }
  }
  flush();
  return out.join('\n\n') + '\n';
}

// ---------- select & prepare a file ----------
async function selectFile(rel, by) {
  if (!library().includes(rel)) return;
  const full = path.join(MEDIA, rel);
  const st = fs.statSync(full);
  const id = crypto.createHash('md5').update('v2:' + rel + ':' + st.size).digest('hex').slice(0, 12);
  const dir = path.join(CACHE, id);
  fs.mkdirSync(dir, { recursive: true });
  files[id] = full;

  if (job && job.id !== id) { try { job.proc.kill('SIGKILL'); } catch (e) {} job = null; }

  current = { id, rel, mode: 'direct', status: 'preparing', message: '', duration: null, audio: [], subs: [] };
  room = { playing: false, position: 0, at: Date.now() };
  io.emit('file', info());
  io.emit('sync', syncPayload({ action: 'change', by }));

  const p = await probe(full);
  const streams = (p && p.streams) || [];
  const A = streams.filter(s => s.codec_type === 'audio');
  const S = streams.filter(s => s.codec_type === 'subtitle' && TEXT_SUBS.has(s.codec_name));
  const V = streams.find(s => s.codec_type === 'video');
  if (p && p.format && p.format.duration) current.duration = parseFloat(p.format.duration);
  current.audio = A.map((s, i) => trackName(s, i, 'Audio'));

  // sidecar subtitles (same name as video, .srt/.vtt/.ass)
  const stem = rel.slice(0, rel.length - path.extname(rel).length);
  for (const ext of ['.vtt', '.srt', '.ass']) {
    const side = path.join(MEDIA, stem + ext);
    if (!fs.existsSync(side)) continue;
    const out = path.join(dir, 'side_' + ext.slice(1) + '.vtt');
    let ok = false;
    try {
      if (ext === '.vtt') { fs.copyFileSync(side, out); ok = true; }
      else if (ext === '.srt') { fs.writeFileSync(out, srtToVtt(fs.readFileSync(side))); ok = true; }
      else if (FF) ok = await run('ffmpeg', ['-y', '-v', 'error', '-i', side, '-f', 'webvtt', out]);
    } catch (e) {}
    if (ok) current.subs.push({ name: 'External (' + ext.slice(1) + ')', url: '/hls/' + id + '/' + path.basename(out) });
  }
  // embedded subtitle tracks -> WebVTT
  if (FF) for (let k = 0; k < S.length; k++) {
    const out = path.join(dir, 'sub' + k + '.vtt');
    if (fs.existsSync(out) || await run('ffmpeg', ['-y', '-v', 'error', '-i', full, '-map', '0:s:' + k, '-f', 'webvtt', out]))
      current.subs.push({ name: trackName(S[k], k, 'Subtitle'), url: '/hls/' + id + '/sub' + k + '.vtt' });
  }

  // direct stream vs HLS remux (needed for switchable audio tracks)
  const ext = path.extname(rel).toLowerCase();
  const directContainer = ['.mp4', '.m4v', '.webm', '.mov'].includes(ext);
  const codecsOk = !p || ((!A[0] || OK_A.has(A[0].codec_name)) && (!V || OK_V.has(V.codec_name)));
  // browsers can't decode HEVC/x265, 10-bit H.264, MPEG-4 ASP etc. -> must convert
  const tenBit = !!(V && /10|12/.test(String(V.pix_fmt || '')));
  const needTranscode = !!(V && (!OK_V.has(V.codec_name) || (V.codec_name === 'h264' && tenBit)));
  const direct = !FF || (directContainer && A.length <= 1 && codecsOk && !needTranscode);

  if (direct) {
    current.mode = 'direct';
    if (!FF) {
      if (!directContainer) current.message = 'ffmpeg not installed - this format may not play in browsers.';
      else current.message = 'ffmpeg not installed - track switching disabled, playing default tracks only.';
    }
  } else {
    current.mode = 'hls';
    const master = path.join(dir, 'master.m3u8');
    const doneFlag = path.join(dir, 'done');
    if (!fs.existsSync(doneFlag)) {
      const args = ['-y', '-v', 'error', '-progress', 'pipe:1', '-nostats', '-fflags', '+genpts', '-i', full, '-map', '0:v:0']
        .concat(needTranscode ? videoArgs(ENC) : ['-c:v', 'copy']);
      if (needTranscode) {
        current.message = 'Converting ' + V.codec_name.toUpperCase() + (tenBit ? ' 10-bit' : '') + ' to H.264 (' + ENC + '). You can start watching now; seeking ahead only works up to the converted part.';
      }
      A.forEach((s, i) => args.push('-map', '0:a:' + i));
      if (A.length) args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
      const vsm = ['v:0,agroup:aud']
        .concat(A.map((s, i) => 'a:' + i + ',agroup:aud' + (i === 0 ? ',default:yes' : '') + ',name:a' + i)).join(' ');
      args.push('-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments',
        '-master_pl_name', 'master.m3u8', '-var_stream_map', vsm,
        '-hls_segment_filename', path.join(dir, 'v%v_s%06d.ts'), path.join(dir, 'v%v.m3u8'));
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'inherit'] });
      let lastEmit = 0;
      proc.stdout.on('data', d => {
        const m = /out_time_us=(\d+)/.exec(d.toString());
        if (!m || !current || current.id !== id || !current.duration) return;
        const pct = Math.min(99, Math.floor(parseInt(m[1], 10) / 1e6 / current.duration * 100));
        if (Date.now() - lastEmit > 2000) { lastEmit = Date.now(); io.emit('progress', { id, pct }); }
      });
      job = { id, proc };
      proc.on('close', c => {
        if (job && job.id === id) job = null;
        if (c === 0) {
          try { fs.writeFileSync(doneFlag, '1'); } catch (e) {}
          if (current && current.id === id) { current.message = ''; io.emit('file', info()); io.emit('progress', { id, pct: 100 }); }
        }
        else if (current && current.id === id && !fs.existsSync(master)) {
          current.status = 'error';
          current.message = 'Conversion failed (' + (ENC || 'ffmpeg') + '). Check the server window for errors.';
          io.emit('file', info());
        }
      });
      for (let i = 0; i < 120 && !fs.existsSync(master); i++) await sleep(500);
      if (!fs.existsSync(master)) {
        if (current && current.id === id && current.status !== 'error') {
          current.status = 'error';
          current.message = current.message || 'Remux did not start - is ffmpeg installed?';
          io.emit('file', info());
        }
        return;
      }
      // wait until the first couple of video segments exist
      for (let i = 0; i < 120 && !fs.existsSync(path.join(dir, 'v0_s000001.ts')) && !fs.existsSync(doneFlag); i++) await sleep(500);
    }
  }
  if (current && current.id === id) { current.status = 'ready'; io.emit('file', info()); }
}

// ---------- subtitle upload (adds a track for everyone) ----------
app.post('/api/subtitle', express.raw({ type: () => true, limit: '30mb' }), async (req, res) => {
  if (!current) return res.status(400).json({ error: 'select a video first' });
  const name = String(req.query.name || 'subtitle.srt');
  const ext = path.extname(name).toLowerCase();
  if (!['.srt', '.vtt', '.ass', '.ssa'].includes(ext)) return res.status(400).json({ error: 'use a .srt, .vtt or .ass file' });
  const dir = path.join(CACHE, current.id);
  const idx = current.subs.length;
  const out = path.join(dir, 'up' + idx + '.vtt');
  try {
    if (ext === '.vtt') fs.writeFileSync(out, req.body);
    else if (ext === '.srt') fs.writeFileSync(out, srtToVtt(req.body));
    else {
      const tmp = path.join(dir, 'up' + idx + ext);
      fs.writeFileSync(tmp, req.body);
      if (!FF || !(await run('ffmpeg', ['-y', '-v', 'error', '-i', tmp, '-f', 'webvtt', out])))
        return res.status(500).json({ error: '.ass conversion needs ffmpeg on the host' });
    }
  } catch (e) { return res.status(500).json({ error: 'could not save subtitle' }); }
  current.subs.push({ name: path.basename(name, ext).slice(0, 40) + ' (added)', url: '/hls/' + current.id + '/up' + idx + '.vtt' });
  io.emit('file', info());
  res.json({ ok: true });
});

// ---------- direct streaming with range support ----------
const MIME = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo' };
app.get('/stream/:id', (req, res) => {
  const full = files[req.params.id];
  if (!full || !fs.existsSync(full)) return res.sendStatus(404);
  const size = fs.statSync(full).size;
  const type = MIME[path.extname(full).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { 'Content-Length': size, 'Content-Type': type, 'Accept-Ranges': 'bytes' });
    return fs.createReadStream(full).pipe(res);
  }
  const m = /bytes=(\d*)-(\d*)/.exec(range) || [];
  const start = m[1] ? parseInt(m[1], 10) : 0;
  const end = Math.min(m[2] ? parseInt(m[2], 10) : size - 1, size - 1);
  if (start >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
  res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
    'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Type': type });
  fs.createReadStream(full, { start, end }).pipe(res);
});

// ---------- realtime sync ----------
const viewers = () => [...io.sockets.sockets.values()].map(s => s.data.nick).filter(Boolean);
io.on('connection', s => {
  s.on('join', n => {
    s.data.nick = String(n || 'anon').slice(0, 24).trim() || 'anon';
    io.emit('viewers', viewers());
    s.emit('file', info());
    s.emit('sync', syncPayload());
  });
  s.on('select', rel => { selectFile(String(rel), s.data.nick).catch(e => console.error(e.message)); });
  s.on('control', c => {
    if (!current || current.status !== 'ready' || !c) return;
    if (room.playing) room.position += (Date.now() - room.at) / 1000;
    const pos = Number.isFinite(+c.position) ? Math.max(0, +c.position) : room.position;
    if (c.action === 'play') { room.playing = true; room.position = pos; }
    else if (c.action === 'pause') { room.playing = false; room.position = pos; }
    else if (c.action === 'seek') { room.position = pos; }
    else return;
    room.at = Date.now();
    io.emit('sync', syncPayload({ action: c.action, by: s.data.nick }));
  });
  s.on('disconnect', () => io.emit('viewers', viewers()));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Watch Party running!\n');
  console.log('  You:        http://localhost:' + PORT);
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) for (const n of nets[name])
    if (n.family === 'IPv4' && !n.internal) console.log('  Same WiFi:  http://' + n.address + ':' + PORT);
  console.log('  Internet:   cloudflared tunnel --url http://localhost:' + PORT + '   (share the URL it prints)');
  if (FF) console.log('\n  Video converter: ' + ENC + (ENC === 'libx264' ? ' (CPU - no GPU encoder found)' : ' (GPU)'));
  console.log('\n  ffmpeg: ' + (FF ? 'found - full track switching enabled' : 'NOT FOUND - install for audio/subtitle track support (winget install Gyan.FFmpeg)'));
  console.log('  Drop your videos into the media/ folder.\n');
});
