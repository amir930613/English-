#!/usr/bin/env node
// Панель «Команда агентов»: локальный сервер без зависимостей.
// Запускает Claude Code (`claude -p`) в папке команды и транслирует его события в браузер.
// Работает по подписке Claude: переменная ANTHROPIC_API_KEY намеренно убирается из окружения.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const PORT = Number(process.env.PORT) || 3777;
const HOST = '127.0.0.1'; // только этот компьютер: панель умеет запускать команды
const TEAM_DIR = path.resolve(__dirname, '..');
const AGENTS_DIR = path.join(TEAM_DIR, '.claude', 'agents');
const RESULTS_DIR = path.join(TEAM_DIR, 'rezultaty');
const IS_WIN = process.platform === 'win32';
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';

// Инструменты, которые разрешены без вопросов. Bash добавляется, только если включён в панели.
const BASE_TOOLS = ['Agent', 'Task', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch'];
const MODELS = new Set(['', 'opus', 'sonnet', 'haiku']);

let current = null; // запущенный процесс claude (одна задача за раз)

function childEnv() {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY; // иначе Claude Code станет тратить API, а не подписку
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

function readAgents() {
  if (!fs.existsSync(AGENTS_DIR)) return [];
  return fs.readdirSync(AGENTS_DIR)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const text = fs.readFileSync(path.join(AGENTS_DIR, f), 'utf8');
      const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const meta = {};
      if (m) {
        for (const line of m[1].split(/\r?\n/)) {
          const i = line.indexOf(':');
          if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
        }
      }
      return {
        name: meta.name || f.replace(/\.md$/, ''),
        description: meta.description || '',
        model: meta.model || 'inherit',
        tools: meta.tools || '',
      };
    });
}

function sendJson(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 1e6) reject(new Error('слишком большой запрос'));
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
  });
}

// Защита от запросов с чужих сайтов, открытых в том же браузере.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === `http://${HOST}:${PORT}` || origin === `http://localhost:${PORT}`;
}

function checkClaude() {
  return new Promise((resolve) => {
    execFile(CLAUDE_BIN, ['--version'], { shell: IS_WIN, env: childEnv(), timeout: 20000 }, (err, stdout) => {
      if (err) resolve({ ok: false, error: 'Команда claude не найдена. Установите Claude Code и войдите в аккаунт (см. README).' });
      else resolve({ ok: true, version: String(stdout).trim() });
    });
  });
}

function runTask(req, res, body) {
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return sendJson(res, 400, { error: 'Пустое указание' });
  if (current) return sendJson(res, 409, { error: 'Команда уже работает над задачей. Дождитесь окончания или нажмите «Стоп».' });

  const model = MODELS.has(body.model) ? body.model : '';
  const tools = body.allowBash ? [...BASE_TOOLS, 'Bash'] : BASE_TOOLS;
  const args = ['-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits', '--allowedTools', tools.join(',')];
  if (model) args.push('--model', model);
  if (body.sessionId && /^[0-9a-f-]{36}$/i.test(body.sessionId)) args.push('--resume', body.sessionId);

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
  const emit = (obj) => res.write(JSON.stringify(obj) + '\n');
  emit({ type: 'panel', event: 'start', model: model || 'по умолчанию', bash: !!body.allowBash });

  // Указание передаётся через stdin: так кавычки и переносы строк не ломаются ни в одной ОС.
  const child = spawn(CLAUDE_BIN, args, { cwd: TEAM_DIR, env: childEnv(), shell: IS_WIN });
  current = child;
  child.stdin.end(prompt);

  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'stream_event') continue; // посимвольный поток браузеру не нужен
        res.write(line + '\n');
      } catch {
        emit({ type: 'panel', event: 'log', text: line });
      }
    }
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.on('error', (err) => {
    emit({ type: 'panel', event: 'error', text: err.code === 'ENOENT'
      ? 'Команда claude не найдена. Установите Claude Code и войдите в аккаунт (см. README).'
      : String(err.message) });
  });
  child.on('close', (code, signal) => {
    current = null;
    const text = stderr.replace(/Warning: no stdin data received[^\n]*\n?/g, '').trim();
    emit({ type: 'panel', event: 'end', code, signal, stderr: text.slice(-2000) });
    res.end();
  });
  // Закрытая вкладка не останавливает задачу: результат всё равно сохранится в сессии.
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}`);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/api/team') {
      return sendJson(res, 200, { agents: readAgents(), busy: !!current, resultsDir: RESULTS_DIR });
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, await checkClaude());
    }
    if (req.method === 'POST' && url.pathname === '/api/run') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Запрос с чужого сайта' });
      return runTask(req, res, await readBody(req));
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'Запрос с чужого сайта' });
      if (current) {
        if (IS_WIN) spawn('taskkill', ['/pid', String(current.pid), '/T', '/F']);
        else current.kill('SIGTERM');
      }
      return sendJson(res, 200, { stopped: true });
    }
    sendJson(res, 404, { error: 'Не найдено' });
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { error: String(e.message || e) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  const link = `http://localhost:${PORT}`;
  console.log(`\n  Панель «Команда агентов» запущена: ${link}`);
  console.log(`  Папка команды: ${TEAM_DIR}`);
  console.log('  Остановить: Ctrl+C\n');
  if (!process.env.NO_OPEN) {
    const opener = IS_WIN ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const oargs = IS_WIN ? ['/c', 'start', '', link] : [link];
    try { spawn(opener, oargs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
  }
});
