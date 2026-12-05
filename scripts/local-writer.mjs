import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const HOST = '127.0.0.1';
const PORT = Number(process.env.ETHRA_WRITER_PORT) || 47821;
const CONFIG_PATH = path.resolve(process.cwd(), 'writer.config.json');

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.baseDir === 'string' && parsed.baseDir.trim()) {
        return { baseDir: path.resolve(parsed.baseDir.trim()) };
      }
    }
  } catch {
    // ignore invalid config
  }
  const envDir = process.env.ETHRA_RAWS_DIR?.trim();
  const fallback = envDir || path.join(os.homedir(), 'Documents', 'EthraScrappyRaws');
  return { baseDir: path.resolve(fallback) };
}

function saveConfig(baseDir) {
  const resolved = path.resolve(baseDir);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ baseDir: resolved }, null, 2), 'utf8');
  return { baseDir: resolved };
}

function safeResolveInside(baseDir, ...segments) {
  const cleanSegments = segments.map((s) =>
    String(s || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim(),
  );
  if (cleanSegments.some((s) => !s || s === '.' || s === '..')) {
    throw new Error('Nombre de carpeta o archivo inválido.');
  }
  const target = path.resolve(baseDir, ...cleanSegments);
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (target !== baseDir && !target.startsWith(baseWithSep)) {
    throw new Error('Ruta fuera de la carpeta base permitida.');
  }
  return target;
}

function scanChapterFolder(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return { exists: false, maxNum: 0, nextNum: 1, prefix: 'capitulo_' };
  }
  const files = fs.readdirSync(dirPath);
  let maxNum = 0;
  let capCount = 0;
  let plainCount = 0;

  for (const name of files) {
    const capMatch = /^capitulo_(\d+)\.md$/i.exec(name);
    if (capMatch) {
      capCount++;
      const n = Number(capMatch[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
      continue;
    }
    const plainMatch = /^(\d+)\.md$/i.exec(name);
    if (plainMatch) {
      plainCount++;
      const n = Number(plainMatch[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }

  const prefix = plainCount > capCount ? '' : 'capitulo_';
  return { exists: true, maxNum, nextNum: maxNum + 1, prefix };
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 15 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

let config = loadConfig();

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    sendJson(res, 200, { ok: true });
    return;
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, baseDir: config.baseDir });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/config') {
      const body = await readJsonBody(req);
      const nextDir = String(body.baseDir || '').trim();
      if (!nextDir) {
        sendJson(res, 400, { ok: false, error: 'Falta baseDir' });
        return;
      }
      fs.mkdirSync(path.resolve(nextDir), { recursive: true });
      config = saveConfig(nextDir);
      sendJson(res, 200, { ok: true, baseDir: config.baseDir });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/scan') {
      const folder = url.searchParams.get('folder') || '';
      const dirPath = safeResolveInside(config.baseDir, folder);
      const info = scanChapterFolder(dirPath);
      sendJson(res, 200, { ok: true, folder, path: dirPath, ...info });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/write') {
      const body = await readJsonBody(req);
      const folder = String(body.folder || '').trim();
      const content = String(body.content ?? '');
      const forcedFilename = body.filename ? String(body.filename).trim() : '';

      const dirPath = safeResolveInside(config.baseDir, folder);
      fs.mkdirSync(dirPath, { recursive: true });

      let filename = forcedFilename;
      if (!filename) {
        const scan = scanChapterFolder(dirPath);
        filename = `${scan.prefix}${scan.nextNum}.md`;
      }

      const filePath = safeResolveInside(dirPath, filename);
      fs.writeFileSync(filePath, content, 'utf8');
      const after = scanChapterFolder(dirPath);
      sendJson(res, 200, {
        ok: true,
        filename,
        filePath,
        nextNum: after.nextNum,
        prefix: after.prefix,
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`EthraScrappy Local Writer escuchando en http://${HOST}:${PORT}`);
  console.log(`Carpeta raíz actual: ${config.baseDir}`);
});
