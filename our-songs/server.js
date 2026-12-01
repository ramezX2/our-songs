const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const INDEX = path.join(__dirname, 'public', 'index.html');
const rooms = new Map();

function getRoom(code) {
  let r = rooms.get(code);
  if (!r) {
    r = {
      clients: new Set(),
      state: { videoId: null, title: '', playing: false, position: 0, ts: Date.now(), seq: 0 },
      queue: [],
      last: Date.now()
    };
    rooms.set(code, r);
  }
  r.last = Date.now();
  return r;
}

function send(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function broadcast(room, event, data) {
  for (const c of room.clients) send(c.res, event, data);
}

function publicState(room) {
  return Object.assign({}, room.state, { queue: room.queue });
}

function pushState(room) {
  room.state.seq += 1;
  broadcast(room, 'state', publicState(room));
}

function currentPosition(room) {
  const s = room.state;
  return s.playing ? s.position + (Date.now() - s.ts) / 1000 : s.position;
}

function loadVideo(room, item) {
  room.state.videoId = item.videoId;
  room.state.title = item.title || '';
  room.state.playing = true;
  room.state.position = 0;
  room.state.ts = Date.now();
}

function playNext(room) {
  const next = room.queue.shift();
  if (next) {
    loadVideo(room, next);
  } else {
    room.state.playing = false;
    room.state.position = 0;
    room.state.ts = Date.now();
  }
}

function cleanTitle(t) {
  return String(t || '').slice(0, 150);
}

function handleAction(room, body, clientId) {
  const s = room.state;
  const now = Date.now();
  const pos = Number.isFinite(body.position) && body.position >= 0 ? body.position : null;

  const who = body.who === 'fafy' || body.who === 'zozo' ? body.who : '';
  if (body.type === 'heart') {
    broadcast(room, 'heart', { by: clientId, who });
    return;
  }
  if (body.type === 'note') {
    broadcast(room, 'note', { by: clientId, who, text: String(body.text || '').slice(0, 60) });
    return;
  }
  if (body.type === 'load') {
    if (!/^[\w-]{11}$/.test(body.videoId || '')) return;
    loadVideo(room, { videoId: body.videoId, title: cleanTitle(body.title) });
  } else if (body.type === 'queue_add') {
    if (!/^[\w-]{11}$/.test(body.videoId || '')) return;
    const item = {
      uid: Math.random().toString(36).slice(2, 10),
      videoId: body.videoId,
      title: cleanTitle(body.title)
    };
    if (!s.videoId) loadVideo(room, item);
    else if (room.queue.length < 50) room.queue.push(item);
  } else if (body.type === 'play_item') {
    const i = room.queue.findIndex(q => q.uid === body.uid);
    if (i < 0) return;
    loadVideo(room, room.queue.splice(i, 1)[0]);
  } else if (body.type === 'clear') {
    room.queue = [];
  } else if (body.type === 'remove') {
    room.queue = room.queue.filter(q => q.uid !== body.uid);
  } else if (body.type === 'play') {
    if (!s.videoId) return;
    s.position = pos !== null ? pos : currentPosition(room);
    s.playing = true;
    s.ts = now;
  } else if (body.type === 'pause') {
    if (!s.videoId) return;
    s.position = pos !== null ? pos : currentPosition(room);
    s.playing = false;
    s.ts = now;
  } else if (body.type === 'seek') {
    if (!s.videoId || pos === null) return;
    s.position = pos;
    s.ts = now;
  } else if (body.type === 'next') {
    playNext(room);
  } else if (body.type === 'ended') {
    if (body.videoId !== s.videoId) return;
    playNext(room);
  } else {
    return;
  }
  pushState(room);
}

function readBody(req, cb) {
  let data = '';
  req.on('data', chunk => {
    data += chunk;
    if (data.length > 10000) req.destroy();
  });
  req.on('end', () => {
    try {
      cb(JSON.parse(data));
    } catch (e) {
      cb(null);
    }
  });
}

const validRoom = code => /^[a-z0-9-]{3,30}$/.test(code || '');

const LRCLIB_URL = process.env.LRCLIB_URL || 'https://lrclib.net';
const TRANSLATE_URL = process.env.TRANSLATE_URL || 'https://translate.googleapis.com/translate_a/single';
const MYMEMORY_URL = process.env.MYMEMORY_URL || 'https://api.mymemory.translated.net/get';
const lyricsCache = new Map();
const lyricsPending = new Map();

function getJson(url) {
  return fetch(url, {
    headers: { 'User-Agent': 'our-songs personal project' },
    signal: AbortSignal.timeout(8000)
  }).then(r => {
    if (!r.ok) throw new Error('http ' + r.status);
    return r.json();
  });
}

function cleanSongTitle(t) {
  return String(t || '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(official|lyrics?|lyric video|music video|video|audio|hd|hq|4k|visualizer|live)\b/gi, ' ')
    .replace(/[|•"“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseLrc(text) {
  const lines = [];
  for (const raw of String(text || '').split('\n')) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const words = raw.replace(/\[[^\]]*\]/g, '').trim();
    if (!stamps.length || !words) continue;
    for (const m of stamps) lines.push({ t: Number(m[1]) * 60 + Number(m[2]), en: words });
  }
  return lines.sort((a, b) => a.t - b.t);
}

function parsePlain(text) {
  return String(text || '').split('\n').map(s => s.trim()).filter(Boolean).map(en => ({ t: null, en }));
}

async function findLyrics(title, dur) {
  const cleaned = cleanSongTitle(title);
  const queries = [cleaned.replace(/\s+-\s+/g, ' ')];
  if (cleaned.includes(' - ')) queries.push(cleaned.split(' - ').slice(1).join(' '));
  for (const q of queries) {
    if (!q) continue;
    let list;
    try {
      list = await getJson(LRCLIB_URL + '/api/search?q=' + encodeURIComponent(q));
    } catch (e) {
      continue;
    }
    if (!Array.isArray(list) || !list.length) continue;
    const close = x => !dur || Math.abs((x.duration || 0) - dur) <= 6;
    const pick =
      list.find(x => x.syncedLyrics && close(x)) ||
      list.find(x => x.syncedLyrics) ||
      list.find(x => x.plainLyrics);
    if (pick) {
      if (pick.syncedLyrics) return { synced: true, lines: parseLrc(pick.syncedLyrics) };
      return { synced: false, lines: parsePlain(pick.plainLyrics) };
    }
  }
  return null;
}

async function translateChunk(lines) {
  const q = lines.join('\n');
  const url = TRANSLATE_URL + '?client=gtx&sl=auto&tl=ar&dt=t&q=' + encodeURIComponent(q);
  const j = await getJson(url);
  const out = j[0].map(s => s[0]).join('').replace(/\n+$/, '').split('\n');
  return out.length === lines.length ? out.map(s => s.trim()) : null;
}

async function translateOne(line) {
  try {
    const r = await translateChunk([line]);
    if (r && r[0]) return r[0];
  } catch (e) {}
  try {
    const j = await getJson(MYMEMORY_URL + '?langpair=en|ar&q=' + encodeURIComponent(line.slice(0, 400)));
    const t = (j.responseData && j.responseData.translatedText) || '';
    return /MYMEMORY WARNING|QUERY LENGTH|INVALID/i.test(t) ? '' : t;
  } catch (e) {
    return '';
  }
}

async function translateLines(lines) {
  const texts = lines.map(l => l.en);
  const result = new Array(texts.length).fill('');
  let i = 0;
  let fails = 0;
  while (i < texts.length && fails < 3) {
    let j = i;
    let size = 0;
    while (j < texts.length && size + texts[j].length < 800) { size += texts[j].length + 1; j++; }
    if (j === i) j = i + 1;
    const chunk = texts.slice(i, j);
    let got = null;
    try { got = await translateChunk(chunk); } catch (e) {}
    if (got) {
      got.forEach((s, k) => { result[i + k] = s; });
      fails = 0;
    } else {
      for (let k = 0; k < chunk.length && fails < 3; k++) {
        const r = await translateOne(chunk[k]);
        if (r) { result[i + k] = r; fails = 0; } else fails++;
      }
    }
    i = j;
  }
  return result;
}

function mostlyArabic(lines) {
  const all = lines.map(l => l.en).join(' ');
  const letters = (all.match(/\p{L}/gu) || []).length;
  const arabic = (all.match(/[؀-ۿ]/g) || []).length;
  return letters > 0 && arabic / letters > 0.5;
}

async function buildLyrics(title, dur) {
  const found = await findLyrics(title, dur);
  if (!found || !found.lines.length) return { found: false };
  const lines = found.lines.slice(0, 250);
  const arabic = mostlyArabic(lines);
  let translated = arabic;
  if (!arabic) {
    const ar = await translateLines(lines);
    lines.forEach((l, k) => { l.ar = ar[k] || ''; });
    translated = ar.filter(Boolean).length >= lines.length * 0.6;
  }
  return { found: true, synced: found.synced, lines, arabic, translated };
}

function getLyrics(id, title, dur) {
  const hit = lyricsCache.get(id);
  if (hit && hit.exp > Date.now()) return Promise.resolve(hit.r);
  if (lyricsPending.has(id)) return lyricsPending.get(id);
  const p = buildLyrics(title, dur).then(r => {
    if (r.found) lyricsCache.set(id, { r, exp: Date.now() + (r.translated ? 7 * 24 * 3600e3 : 5 * 60e3) });
    lyricsPending.delete(id);
    return r;
  }, () => {
    lyricsPending.delete(id);
    return { found: false };
  });
  lyricsPending.set(id, p);
  return p;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/') {
    fs.readFile(INDEX, (err, html) => {
      if (err) {
        res.writeHead(500);
        res.end('index.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/time') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end(String(Date.now()));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/lyrics') {
    const id = url.searchParams.get('id') || '';
    if (!/^[\w-]{11}$/.test(id)) {
      res.writeHead(400);
      res.end('bad id');
      return;
    }
    const title = (url.searchParams.get('title') || '').slice(0, 200);
    const dur = Number(url.searchParams.get('dur')) || 0;
    getLyrics(id, title, dur).then(r => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(r));
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    const code = url.searchParams.get('room');
    if (!validRoom(code)) {
      res.writeHead(400);
      res.end('bad room');
      return;
    }
    const room = getRoom(code);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write('retry: 2000\n\n');
    const client = { res, id: url.searchParams.get('client') || '' };
    room.clients.add(client);
    send(res, 'state', publicState(room));
    broadcast(room, 'presence', { count: room.clients.size });
    const keep = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(keep);
      room.clients.delete(client);
      room.last = Date.now();
      broadcast(room, 'presence', { count: room.clients.size });
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api') {
    readBody(req, body => {
      if (!body || !validRoom(body.room)) {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      handleAction(getRoom(body.room), body, String(body.client || ''));
      res.writeHead(204);
      res.end();
    });
    return;
  }

  res.writeHead(404);
  res.end('not found');
});

setInterval(() => {
  const limit = Date.now() - 6 * 60 * 60 * 1000;
  for (const [code, room] of rooms) {
    if (room.clients.size === 0 && room.last < limit) rooms.delete(code);
  }
}, 30 * 60 * 1000);

server.listen(PORT, () => console.log('running on port ' + PORT));
