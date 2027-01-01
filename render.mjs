// Frame-by-frame renderer for dig-shorts.html (1080x1920, 60 fps).
// Encoder: libx264 CRF 18, preset slow, maxrate 24 Mbps (the HTML export bitrate),
// so the full-quality final stays browser-uploadable (<=~141 MB for ~46.8 s).
// Modes:
//   node render.mjs stills          -> stills/*.png + stills/meta.json
//   node render.mjs part <k>        -> part-k<k>.mp4 (silent) + part-k<k>.json, k = 1..20
//   node render.mjs audio <out.wav> -> full voice + sound-effects mix, rendered once
//   node render.mjs join            -> final.mp4 from part-k1..k20.mp4 + mix.wav
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PARTS = 20;
const mode = process.argv[2];

export function splitFrames(totalFrames, parts = PARTS) {
  const base = Math.floor(totalFrames / parts);
  const rem = totalFrames % parts;
  const out = [];
  let start = 0;
  for (let k = 1; k <= parts; k++) {
    const count = base + (k <= rem ? 1 : 0);
    out.push({ k, start, end: start + count - 1, count });
    start += count;
  }
  return out;
}

function serve() {
  const types = { '.html': 'text/html', '.json': 'application/json', '.js': 'text/javascript', '.mjs': 'text/javascript' };
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'dig-shorts.html';
    const file = path.join(ROOT, name);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function openEngine() {
  const readParts = (prefix) => fs.readdirSync(path.join(ROOT, 'assets')).filter((n) => n.startsWith(prefix + '-')).sort((a, b) => parseInt(a.split('-')[1]) - parseInt(b.split('-')[1])).map((n) => fs.readFileSync(path.join(ROOT, 'assets', n), 'utf8')).join('');
  const people = readParts('people');
  const voiceB64 = readParts('voice').replace(/\s/g, '');
  const server = await serve();
  const port = server.address().port;
  const browser = await chromium.launch({
    args: [
      '--no-sandbox', '--disable-dev-shm-usage',
      '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const page = await browser.newPage({ viewport: { width: 540, height: 960 } });
  page.on('console', (m) => { if (['warning', 'error'].includes(m.type())) console.log('[page]', m.type(), m.text()); });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  // The page reads window.PEOPLE when its module script runs, so inject before any page script.
  await page.addInitScript(`window.PEOPLE = ${people};`);
  await page.goto(`http://127.0.0.1:${port}/dig-shorts.html`, { waitUntil: 'load', timeout: 60000 });
  // ENGINE is set only after asset loads finish (the page itself races them at 120 s).
  await page.waitForFunction(() => !!window.ENGINE, null, { timeout: 240000 });
  await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await window.ENGINE.setVoice(bytes.buffer);
  }, voiceB64);
  const info = await page.evaluate(() => ({
    total: window.ENGINE.times().total,
    fps: window.ENGINE.FPS, width: window.ENGINE.W, height: window.ENGINE.H,
    missing: window.ENGINE.missing(), castReady: window.ENGINE.castReady(),
    msg: document.getElementById('msg')?.textContent || '',
  }));
  info.totalFrames = Math.round(info.total * info.fps);
  info.split = splitFrames(info.totalFrames);
  console.log('engine info:', JSON.stringify(info));
  if (!info.castReady) throw new Error('3D character data (window.PEOPLE) was not loaded by the page');
  return { browser, page, server, info };
}

async function framePng(page, frameIndex, fps) {
  const b64 = await page.evaluate(async (t) => {
    window.ENGINE.frame(t);
    return document.getElementById('out').toDataURL('image/png').split(',')[1];
  }, frameIndex / fps);
  return Buffer.from(b64, 'base64');
}

async function stills() {
  const { browser, page, server, info } = await openEngine();
  try {
    const dir = path.join(ROOT, 'stills');
    fs.mkdirSync(dir, { recursive: true });
    const picks = [
      ['still-1-start', 0],
      ['still-2-2s', Math.min(2 * info.fps, info.totalFrames - 1)],
      ['still-3-middle', Math.floor((info.totalFrames - 1) / 2)],
      ['still-4-end', info.totalFrames - 1],
    ];
    const files = [];
    for (const [label, f] of picks) {
      const name = `${label}-f${f}.png`;
      fs.writeFileSync(path.join(dir, name), await framePng(page, f, info.fps));
      files.push({ file: name, frame: f, seconds: f / info.fps });
      console.log('wrote', name);
    }
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...info, stills: files }, null, 2));
    if (info.missing > 0) console.log(`WARNING: ${info.missing} asset(s) did not load: ${info.msg}`);
  } finally {
    await browser.close(); server.close();
  }
}

async function part(k) {
  if (!Number.isInteger(k) || k < 1 || k > PARTS) throw new Error(`part must be 1..${PARTS}`);
  const { browser, page, server, info } = await openEngine();
  try {
    if (info.missing > 0) throw new Error(`${info.missing} asset(s) did not load in this job; failing so only this part is re-run. Page said: ${info.msg}`);
    const range = info.split[k - 1];
    const out = path.join(ROOT, `part-k${k}.mp4`);
    const ff = spawn('ffmpeg', [
      '-y', '-f', 'image2pipe', '-framerate', String(info.fps), '-i', '-',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', String(info.fps),
      '-crf', '18', '-preset', 'slow', '-maxrate', '21M', '-bufsize', '42M',
      '-x264-params', 'keyint=120:min-keyint=120:scenecut=0',
      out,
    ], { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = new Promise((resolve, reject) => {
      ff.on('error', reject);
      ff.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
    });
    for (let f = range.start; f <= range.end; f++) {
      const png = await framePng(page, f, info.fps);
      if (!ff.stdin.write(png)) await new Promise((r) => ff.stdin.once('drain', r));
      if ((f - range.start) % 30 === 0) console.log(`k${k}: frame ${f} (${f - range.start + 1}/${range.count})`);
    }
    ff.stdin.end();
    await done;
    fs.writeFileSync(path.join(ROOT, `part-k${k}.json`), JSON.stringify({ ...range, total: info.total, totalFrames: info.totalFrames, fps: info.fps, width: info.width, height: info.height }, null, 2));
    console.log(`k${k} done: frames ${range.start}..${range.end} (${range.count})`);
  } finally {
    await browser.close(); server.close();
  }
}

async function audio(outName) {
  const { browser, page, server, info } = await openEngine();
  try {
    const chunks = [];
    await page.exposeFunction('__sendAudioChunk', (b64) => { chunks.push(Buffer.from(b64, 'base64')); });
    const meta = await page.evaluate(async () => {
      const buf = await window.ENGINE.mix(); // voice + sound effects, once, full length
      const rate = buf.sampleRate, n = buf.length, ch = [buf.getChannelData(0), buf.getChannelData(1)];
      const bytes = new Uint8Array(44 + n * 4);
      const dv = new DataView(bytes.buffer);
      const wstr = (o, s) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i); };
      wstr(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); wstr(8, 'WAVEfmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
      dv.setUint32(24, rate, true); dv.setUint32(28, rate * 4, true);
      dv.setUint16(32, 4, true); dv.setUint16(34, 16, true); wstr(36, 'data');
      dv.setUint32(40, n * 4, true);
      for (let i = 0; i < n; i++) for (let c = 0; c < 2; c++) {
        const v = Math.max(-1, Math.min(1, ch[c][i]));
        dv.setInt16(44 + i * 4 + c * 2, v < 0 ? v * 32768 : v * 32767, true);
      }
      const CH = 3 * 1024 * 1024;
      for (let o = 0; o < bytes.length; o += CH) {
        let s = '';
        const slice = bytes.subarray(o, o + CH);
        for (let i = 0; i < slice.length; i += 32768) s += String.fromCharCode(...slice.subarray(i, i + 32768));
        await window.__sendAudioChunk(btoa(s));
      }
      return { sampleRate: rate, samples: n, seconds: n / rate };
    });
    fs.writeFileSync(path.join(ROOT, outName), Buffer.concat(chunks));
    console.log('audio:', JSON.stringify({ ...meta, total: info.total }));
  } finally {
    await browser.close(); server.close();
  }
}

function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames,width,height,r_frame_rate', '-show_entries', 'format=duration',
    '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe failed for ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

function join() {
  const metas = [];
  for (let k = 1; k <= PARTS; k++) {
    const mp4 = path.join(ROOT, `part-k${k}.mp4`);
    const meta = JSON.parse(fs.readFileSync(path.join(ROOT, `part-k${k}.json`), 'utf8'));
    const p = probe(mp4);
    const frames = Number(p.streams[0].nb_read_frames);
    console.log(`k${k}: expected ${meta.count} frames (${meta.start}..${meta.end}), file has ${frames}`);
    if (frames !== meta.count) throw new Error(`k${k} frame count mismatch: expected ${meta.count}, got ${frames}`);
    if (k > 1 && meta.start !== metas[k - 2].end + 1) throw new Error(`gap/overlap before k${k}`);
    metas.push(meta);
  }
  const totalFrames = metas.reduce((a, m) => a + m.count, 0);
  if (totalFrames !== metas[0].totalFrames) throw new Error(`total frames ${totalFrames} != ${metas[0].totalFrames}`);
  const list = metas.map((m) => `file 'part-k${m.k}.mp4'`).join('\n') + '\n';
  fs.writeFileSync(path.join(ROOT, 'concat.txt'), list);
  const run = (args) => {
    const r = spawnSync('ffmpeg', args, { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`ffmpeg failed: ${args.join(' ')}`);
  };
  // Join in number order without re-encoding, then add the full voice+SFX mix once as AAC.
  run(['-y', '-f', 'concat', '-safe', '0', '-i', 'concat.txt', '-i', 'mix.wav',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', 'final.mp4']);
  const p = probe(path.join(ROOT, 'final.mp4'));
  const frames = Number(p.streams[0].nb_read_frames);
  const duration = Number(p.format.duration);
  console.log(`final: ${frames} frames, duration ${duration}s, expected ${totalFrames} frames / ${metas[0].total}s`);
  if (frames !== totalFrames) throw new Error(`final frame count ${frames} != ${totalFrames}`);
  fs.writeFileSync(path.join(ROOT, 'final.json'), JSON.stringify({
    totalFrames, duration, expectedTotal: metas[0].total,
    fps: metas[0].fps, width: metas[0].width, height: metas[0].height,
    parts: metas.map(({ k, start, end, count }) => ({ k, start, end, count })),
  }, null, 2));
}

if (mode === 'stills') await stills();
else if (mode === 'part') await part(Number(process.argv[3]));
else if (mode === 'audio') await audio(process.argv[3] || 'mix.wav');
else if (mode === 'join') join();
else { console.error('usage: node render.mjs stills | part <k> | audio <out.wav> | join'); process.exit(2); }
