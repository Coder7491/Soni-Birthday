'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = ROOT_DIR;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const WISHES_FILE = path.join(DATA_DIR, 'wishes.json');
const CARD_FILE = path.join(DATA_DIR, 'card.json');

const MAX_BODY_BYTES = 16 * 1024;
const ALLOWED_EMOJIS = new Set(['🎂', '✨', '💖', '🎉', '🌟', '💐', '🥂', '🎈']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.mpeg': 'audio/mpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

const DEFAULT_CARD = {
  recipient: 'सोनी',
  dob: '2004-12-12',
  senderName: 'दिल की गहराइयों से',
  spotlightTitle: 'सोनी के नाम, 22वें जन्मदिन पर',
  spotlightMessage:
    '12 दिसंबर 2004 से लेकर आज तक, आपकी मौजूदगी ने हर पल को और खूबसूरत बनाया है। दुआ है कि आपका 22वाँ साल निडर सपनों, सुकून भरी सुबहों, बेहिसाब हँसी और आपके दिल की हर नेक तमन्ना के पूरा होने का साल बने।'
};

const DEFAULT_WISHES = [
  {
    id: 'wish-1',
    author: 'सितारों की दुआएँ',
    relation: '22वाँ अध्याय',
    emoji: '✨',
    message:
      'सोनी, 22वें जन्मदिन की हार्दिक शुभकामनाएँ! 12 दिसंबर 2004 से आज तक आपकी अच्छाई और मुस्कान हर किसी को प्रेरित करती है। इस साल आप पहले से भी ज़्यादा चमकें!',
    likes: 22,
    createdAt: '2026-11-28T00:00:00.000Z'
  }
];

/**
 * Ensures data directory and seed JSON files exist before serving requests.
 */
async function ensureDataFiles() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  if (!fs.existsSync(WISHES_FILE)) {
    await fsp.writeFile(WISHES_FILE, JSON.stringify(DEFAULT_WISHES, null, 2), 'utf8');
  }
  if (!fs.existsSync(CARD_FILE)) {
    await fsp.writeFile(CARD_FILE, JSON.stringify(DEFAULT_CARD, null, 2), 'utf8');
  }
}

/**
 * Reads and parses a JSON file safely with a fallback value.
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return structuredClone(fallback);
  }
}

/**
 * Atomically writes JSON data to disk via a temporary file rename.
 * @param {string} filePath
 * @param {unknown} data
 */
async function writeJsonFile(filePath, data) {
  const tempPath = `${filePath}.${crypto.randomUUID()}.tmp`;
  await fsp.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tempPath, filePath);
}

/**
 * Sends a JSON HTTP response with standard headers.
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

/**
 * Reads and parses a request body as JSON up to MAX_BODY_BYTES.
 * @param {http.IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (!err.statusCode) {
        err.statusCode = 400;
      }
      reject(err);
    });
  });
}

/**
 * Sanitizes and validates a text field.
 * @param {unknown} value
 * @param {string} fieldName
 * @param {number} minLen
 * @param {number} maxLen
 * @returns {string}
 */
function cleanText(value, fieldName, minLen, maxLen) {
  if (typeof value !== 'string') {
    const err = new Error(`${fieldName} must be a string`);
    err.statusCode = 400;
    throw err;
  }
  const normalized = value.replace(/\r\n/g, '\n').trim();
  if (normalized.length < minLen || normalized.length > maxLen) {
    const err = new Error(`${fieldName} must be between ${minLen} and ${maxLen} characters`);
    err.statusCode = 400;
    throw err;
  }
  return normalized;
}

/**
 * Serves static files from PUBLIC_DIR with path traversal protection.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} pathname
 */
async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { error: 'Malformed URL' });
    return;
  }

  const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  const resolvedPublic = path.resolve(PUBLIC_DIR);
  const targetPath = path.resolve(resolvedPublic, relativePath);

  if (targetPath !== resolvedPublic && !targetPath.startsWith(`${resolvedPublic}${path.sep}`)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  const normalizedRel = path.relative(resolvedPublic, targetPath).replace(/\\/g, '/');
  const isAllowedAsset =
    normalizedRel === 'index.html' ||
    normalizedRel.startsWith('css/') ||
    normalizedRel.startsWith('js/') ||
    normalizedRel.startsWith('images/');
  if (!isAllowedAsset) {
    sendJson(res, 403, { error: 'Forbidden' });
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(targetPath);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const finalPath = stat.isDirectory() ? path.join(targetPath, 'index.html') : targetPath;
  try {
    const fileData = await fsp.readFile(finalPath);
    const ext = path.extname(finalPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(fileData);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

/**
 * Handles all /api/* routes.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} pathname
 */
async function handleApi(req, res, pathname) {
  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      sendJson(res, 200, {
        status: 'ok',
        recipient: 'Soni',
        dob: '2004-12-12',
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.round(process.uptime())
      });
      return;
    }

    if (pathname === '/api/card' && req.method === 'GET') {
      const card = await readJsonFile(CARD_FILE, DEFAULT_CARD);
      sendJson(res, 200, card);
      return;
    }

    if (pathname === '/api/card' && req.method === 'PUT') {
      const body = await parseJsonBody(req);
      const current = await readJsonFile(CARD_FILE, DEFAULT_CARD);
      const updated = {
        ...current,
        senderName:
          body.senderName !== undefined
            ? cleanText(body.senderName, 'senderName', 1, 60)
            : current.senderName,
        spotlightTitle:
          body.spotlightTitle !== undefined
            ? cleanText(body.spotlightTitle, 'spotlightTitle', 2, 90)
            : current.spotlightTitle,
        spotlightMessage:
          body.spotlightMessage !== undefined
            ? cleanText(body.spotlightMessage, 'spotlightMessage', 5, 500)
            : current.spotlightMessage
      };
      await writeJsonFile(CARD_FILE, updated);
      sendJson(res, 200, updated);
      return;
    }

    if (pathname === '/api/wishes' && req.method === 'GET') {
      const wishes = await readJsonFile(WISHES_FILE, DEFAULT_WISHES);
      sendJson(res, 200, { wishes: Array.isArray(wishes) ? wishes : [] });
      return;
    }

    if (pathname === '/api/wishes' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const author = cleanText(body.author, 'author', 1, 50);
      const message = cleanText(body.message, 'message', 3, 400);
      const relation =
        typeof body.relation === 'string' && body.relation.trim()
          ? cleanText(body.relation, 'relation', 1, 35)
          : 'Friend';
      const emoji =
        typeof body.emoji === 'string' && ALLOWED_EMOJIS.has(body.emoji.trim())
          ? body.emoji.trim()
          : '🎂';

      const newWish = {
        id: `wish-${crypto.randomUUID().slice(0, 8)}`,
        author,
        relation,
        emoji,
        message,
        likes: 0,
        createdAt: new Date().toISOString()
      };

      const wishes = await readJsonFile(WISHES_FILE, DEFAULT_WISHES);
      const nextWishes = [newWish, ...(Array.isArray(wishes) ? wishes : [])].slice(0, 100);
      await writeJsonFile(WISHES_FILE, nextWishes);
      sendJson(res, 201, { wish: newWish });
      return;
    }

    const likeMatch = pathname.match(/^\/api\/wishes\/([a-zA-Z0-9-]+)\/like$/);
    if (likeMatch && req.method === 'POST') {
      const targetId = likeMatch[1];
      const wishes = await readJsonFile(WISHES_FILE, DEFAULT_WISHES);
      const index = wishes.findIndex((item) => item.id === targetId);
      if (index === -1) {
        sendJson(res, 404, { error: 'Wish not found' });
        return;
      }
      wishes[index].likes = Number(wishes[index].likes || 0) + 1;
      await writeJsonFile(WISHES_FILE, wishes);
      sendJson(res, 200, { wish: wishes[index] });
      return;
    }

    const deleteMatch = pathname.match(/^\/api\/wishes\/([a-zA-Z0-9-]+)$/);
    if (deleteMatch && req.method === 'DELETE') {
      const targetId = deleteMatch[1];
      const wishes = await readJsonFile(WISHES_FILE, DEFAULT_WISHES);
      const filtered = wishes.filter((item) => item.id !== targetId);
      if (filtered.length === wishes.length) {
        sendJson(res, 404, { error: 'Wish not found' });
        return;
      }
      await writeJsonFile(WISHES_FILE, filtered);
      sendJson(res, 200, { deletedId: targetId });
      return;
    }

    sendJson(res, 404, { error: 'API endpoint not found' });
  } catch (err) {
    const statusCode = err && typeof err.statusCode === 'number' ? err.statusCode : 500;
    sendJson(res, statusCode, { error: err?.message || 'Internal server error' });
  }
}

/**
 * Creates the HTTP server instance (useful for both CLI launch and tests).
 * @returns {http.Server}
 */
function createAppServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }

    await serveStatic(req, res, pathname);
  });
}

async function startServer(port = Number(process.env.PORT || 3000)) {
  await ensureDataFiles();
  const server = createAppServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : port;
      console.log(`Soni Birthday Celebration server listening on http://127.0.0.1:${boundPort}`);
      resolve(server);
    });
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

module.exports = {
  createAppServer,
  ensureDataFiles,
  startServer
};
