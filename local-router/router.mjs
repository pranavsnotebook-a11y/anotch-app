// Anotch router: a local OpenAI-compatible endpoint for Anotch.
// Routes each answer to Gemini (API key sent by Anotch) or to the local
// Claude Code CLI (your Claude login), based on ~/anotch-router/config.json.
// Modes: "gemini" | "claude" | "auto" (Claude first, Gemini if Claude fails).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

const HOME = os.homedir();
const DIR = path.join(HOME, 'anotch-router');
const CONFIG = path.join(DIR, 'config.json');
const WORK = path.join(DIR, 'claude-cwd');
const KEY_FILE = path.join(DIR, 'gemini.key');
const PORT = 8787;
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai';
const DEFAULTS = { mode: 'gemini', claudeModel: 'sonnet', geminiModel: 'gemini-3.8-flash' };
const CLAUDE_BIN = [path.join(HOME, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  .find((p) => fs.existsSync(p)) || 'claude';
fs.mkdirSync(WORK, { recursive: true });

const config = () => {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG, 'utf8')) }; }
  catch { return { ...DEFAULTS }; }
};
const log = (...a) => console.log(new Date().toISOString(), ...a);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// ---------- Gemini ----------
async function toGemini(req, res, body, cfg) {
  let auth = req.headers.authorization;
  if (!auth) {
    try { const k = fs.readFileSync(KEY_FILE, 'utf8').trim(); if (k) auth = 'Bearer ' + k; } catch {}
  }
  if (!auth) throw Object.assign(new Error('No Gemini key: save it to ~/anotch-router/gemini.key'), { status: 401 });
  const payload = { ...body };
  if (!String(payload.model || '').startsWith('gemini')) payload.model = cfg.geminiModel;
  const send = () => fetch(GEMINI + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  let upstream;
  try { upstream = await send(); }
  catch (e) { log('gemini fetch failed, retrying:', e.message); await new Promise((r) => setTimeout(r, 400)); upstream = await send(); }
  if (!upstream.ok && !res.headersSent) {
    const text = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
    return res.end(text);
  }
  res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'text/event-stream' });
  Readable.fromWeb(upstream.body).pipe(res);
}

// ---------- Claude (local CLI) ----------
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  return '';
}

function claudeInput(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const last = rest.pop() || { content: '' };
  const history = rest.map((m) => (m.role === 'assistant' ? 'Assistant: ' : 'User: ') + textOf(m.content)).join('\n\n');
  const blocks = [];
  const lead = history ? 'Earlier in this conversation:\n' + history + '\n\nCurrent question:\n' : '';
  blocks.push({ type: 'text', text: lead + textOf(last.content) });
  if (Array.isArray(last.content)) {
    for (const part of last.content) {
      const url = part?.image_url?.url || '';
      const m = url.match(/^data:(image\/[a-z+.-]+);base64,(.+)$/i);
      if (m) blocks.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
    }
  }
  return { system, user: { type: 'user', message: { role: 'user', content: blocks } } };
}

function toClaude(req, res, body, cfg) {
  return new Promise((resolve, reject) => {
    const { system, user } = claudeInput(body.messages || []);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE')));
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--tools', '', '--model', cfg.claudeModel, '--no-session-persistence',
      '--setting-sources', '', '--strict-mcp-config', '--system-prompt', system || 'You are a helpful assistant.'];
    const child = spawn(CLAUDE_BIN, args, { cwd: WORK, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let started = false, buffer = '', stderr = '', done = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    const start = () => {
      if (started) return;
      started = true;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    };
    const chunk = (delta, finish = null) => {
      start();
      res.write('data: ' + JSON.stringify({ id: 'claude-local', object: 'chat.completion.chunk', model: 'claude-local',
        choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err && !started) return reject(err);
      if (!err) { chunk({}, 'stop'); res.write('data: [DONE]\n\n'); }
      res.end();
      resolve();
    };
    res.on('close', () => { if (!done) child.kill('SIGKILL'); });
    child.stdout.on('data', (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.text) {
          chunk({ content: ev.event.delta.text });
        } else if (ev.type === 'result') {
          if (ev.is_error) finish(new Error('Claude: ' + (ev.result || ev.subtype || 'error')));
          else finish();
        }
      }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish(new Error('Could not start Claude CLI: ' + e.message)));
    child.on('close', (code) => finish(code ? new Error('Claude CLI exited ' + code + ': ' + stderr.slice(-300)) : undefined));
    child.stdin.end(JSON.stringify(user) + '\n');
  });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname.replace(/^\/v1/, '');
  try {
    if (req.method === 'GET' && route === '/models') {
      const cfg = config();
      return sendJson(res, 200, { object: 'list', data: ['router', 'claude-local', cfg.geminiModel].map((id) => ({ id, object: 'model' })) });
    }
    const origin = req.headers.origin || '';
    if (/^http:\/\/(localhost|127\.0\.0\.1):5190$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method === 'GET' && route === '/status') return sendJson(res, 200, config());
    if (req.method === 'POST' && route === '/mode') {
      const { mode } = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (!['claude', 'gemini', 'auto'].includes(mode)) return sendJson(res, 400, { error: { message: 'bad mode' } });
      fs.writeFileSync(CONFIG, JSON.stringify({ ...config(), mode }));
      log('mode ->', mode);
      return sendJson(res, 200, config());
    }
    if (req.method === 'POST' && route === '/audio/transcriptions') {
      const raw = await readBody(req);
      const up = await fetch('http://127.0.0.1:8788/v1/audio/transcriptions', {
        method: 'POST', headers: { 'Content-Type': req.headers['content-type'] }, body: raw
      }).catch(() => null);
      if (!up) return sendJson(res, 503, { error: { message: 'Local Whisper is not running.', code: 'server' } });
      res.writeHead(up.status, { 'Content-Type': 'application/json' });
      return res.end(await up.text());
    }
    if (req.method === 'POST' && route === '/chat/completions') {
      const cfg = config();
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      const model = String(body.model || 'router');
      const mode = model === 'claude-local' ? 'claude' : model.startsWith('gemini') ? 'gemini' : cfg.mode;
      log('answer via', mode);
      if (mode === 'gemini') return await toGemini(req, res, body, cfg);
      try { return await toClaude(req, res, body, cfg); }
      catch (err) {
        log('claude failed:', err.message);
        if (mode === 'auto' && !res.headersSent) { log('falling back to gemini'); return await toGemini(req, res, body, cfg); }
        throw err;
      }
    }
    return sendJson(res, 404, { error: { message: 'Not found: ' + url.pathname } });
  } catch (err) {
    log('error:', err.message);
    if (!res.headersSent) sendJson(res, err.status || 502, { error: { message: err.message, code: 'server' } });
    else res.end();
  }
});

server.listen(PORT, '127.0.0.1', () => log(`Anotch router on http://127.0.0.1:${PORT}/v1 (mode: ${config().mode})`));
