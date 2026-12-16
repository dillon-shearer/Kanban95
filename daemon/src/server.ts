// Kanban95 daemon: static UI, /health, /api (operator), /mcp (agents), /pty and /events websockets on 127.0.0.1:<random port>, backed by <repo>/.kanban95/board.db.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, rmSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocketServer, type WebSocket } from 'ws';
import { handleApi, receiveFeedback, receiveFiling, receiveMessage, receiveRecording, serveContext } from './api.js';
import { countBoard, entryPath, register, tellShell } from './boards.js';
import { innerGitignore, openDb, openGlobalBrain } from './db.js';
import { commitPaths, git, gitWithin, guardFileMode, initRepo, type GitCap } from './git.js';
import { sweep, SWEEP_MS } from './janitor.js';
import { killAll, launch, sessions, sessionsOf, watchSetup, type Session } from './launcher.js';
import { countUnpushed, events, recover, releasePending, tick, typed, watchSilence, type Board } from './lifecycle.js';
import { handleMcp } from './mcp.js';
import { startMemoryLog } from './memlog.js';
import { idle } from './merge.js';
import { halt, loadPaused } from './recording.js';
import { addProject, dataHome, gone, missingHome, onReadOnly, readConfig } from './settings.js';
import { handleSetup, setupPage, startupProject } from './setup.js';
import { initTemplates } from './templates.js';
import { askForCheck } from './update.js';
import { voiceFile } from './voice.js';

const UI_DIR = resolve(import.meta.dirname, '../../ui');
const LOOPBACK = '127.0.0.1';
/** `self` is `127.0.0.1:<port>`. frame-ancestors stops another local page from framing the board (its GET carries no Origin). */
const csp = (self: string) =>
  `default-src 'self' http://${self} ws://${self}; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'`;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
};

export interface Config {
  host?: string;
  port?: number;
  /** Repo whose .kanban95/board.db this daemon owns. */
  repo?: string;
  /** Shell-to-daemon secret required on /api, /events and /pty (docs/SECURITY.md). Random when not given. */
  secret?: string;
  shellId?: number | null;
  shell?: boolean;
  listening?: (port: number, board: Board) => void;
}

/** Rejects any bind address other than loopback. The daemon is never reachable off-host. */
export function validateConfig(c: Config): { host: typeof LOOPBACK; port: number } {
  if (c.host !== undefined && c.host !== LOOPBACK) {
    throw new Error(`refusing to bind ${c.host}: the daemon only listens on ${LOOPBACK}`);
  }
  const port = c.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port ${c.port}`);
  return { host: LOOPBACK, port };
}

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** Only our own origin may talk to us: blocks DNS rebinding and cross-site requests from other local pages. */
const sameOrigin = (req: IncomingMessage, self: string) =>
  req.headers.host === self && (req.headers.origin === undefined || req.headers.origin === `http://${self}`);

const COOKIE = 'k95';
const digest = (s: string) => createHash('sha256').update(s).digest();
/** Constant-time compare; hashing first evens out the lengths. */
const matches = (given: string | null | undefined, secret: string) => given != null && timingSafeEqual(digest(given), digest(secret));
/**
 * Any `k95` or `k95-<port>` cookie. Every board's webview shares one WebView2 profile and cookies ignore the port, so each
 * board sets its own name (`k95-<port>`) and the browser sends all of them to every board; one must hold this secret.
 */
const authed = (req: IncomingMessage, secret: string) =>
  [...(req.headers.cookie ?? '').matchAll(/(?:^|;\s*)k95(?:-\d+)?=([^;]*)/g)].some((m) => matches(m[1], secret));

async function handle(board: Board | null, self: string, secret: string, req: IncomingMessage, res: ServerResponse, setup?: { done: (repo?: string) => void; shell?: boolean }) {
  // The shell loads the UI from this origin, so the CSP must come from here:
  // Tauri only injects its configured CSP into pages it serves itself.
  // 'wasm-unsafe-eval' lets the local speech model's WebAssembly compile (no JS eval). Inline styles are for xterm.js, which
  // writes its theme into a <style> element; inline scripts stay blocked.
  res.setHeader('Content-Security-Policy', csp(self));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!sameOrigin(req, self)) return send(res, 403, 'forbidden origin');

  const url = new URL(req.url ?? '/', `http://${self}`);
  // The shell opens the window on /?k95=<secret>; we trade it for an HttpOnly cookie and redirect to /, so it stays out
  // of the page's history and page scripts never see it (docs/SECURITY.md).
  if (url.searchParams.has(COOKIE)) {
    if (!matches(url.searchParams.get(COOKIE), secret)) return send(res, 401, 'unauthorized');
    res.writeHead(302, { 'Set-Cookie': `${COOKIE}-${self.split(':')[1]}=${secret}; HttpOnly; SameSite=Strict; Path=/`, Location: '/', 'Content-Length': 0 });
    return res.end();
  }
  if (url.pathname === '/api/boards/file' && board) return receiveFiling(board, req, res);
  if (url.pathname === '/api/boards/feedback' && board) return receiveFeedback(board, req, res);
  if (url.pathname === '/api/boards/message' && board) return receiveMessage(board, req, res);
  if (url.pathname.startsWith('/api/recording/relay/') && board) return receiveRecording(board, req, res, url.pathname.slice('/api/recording/relay/'.length));
  if (url.pathname === '/api/context' && board) return serveContext(board, req, res, url);
  if (url.pathname.startsWith('/api/')) {
    if (!authed(req, secret)) return send(res, 401, 'unauthorized');
    return board ? handleApi(board, req, res, url) : handleSetup(req, res, url, setup!);
  }
  if (url.pathname === '/mcp') return board ? handleMcp(board, req, res) : send(res, 404, 'not found');
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
  if (url.pathname === '/health') return send(res, 200, JSON.stringify({ ok: true }), 'application/json');

  if (url.pathname.startsWith('/voice-model/')) {
    const file = await voiceFile(url.pathname);
    return file ? serveFile(req, res, file, 'application/octet-stream') : send(res, 404, 'not found');
  }

  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, 'bad request');
  }
  if (!board && (pathname === '/' || pathname === '/setup.html')) return send(res, 200, setupPage(await readFile(resolve(UI_DIR, 'setup.html'), 'utf8')), MIME['.html']);
  if (pathname.endsWith('/')) pathname += 'index.html';
  const file = resolve(UI_DIR, '.' + pathname);
  if (!file.startsWith(UI_DIR + sep)) return send(res, 403, 'forbidden');
  const type = MIME[extname(file)];
  if (!type) return send(res, 404, 'not found');
  return serveFile(req, res, file, type);
}

async function serveFile(req: IncomingMessage, res: ServerResponse, file: string, type: string) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return send(res, 404, 'not found');
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size });
  if (req.method === 'HEAD') return res.end();
  pipeline(createReadStream(file), res, () => {});
}

type Launch = Parameters<typeof launch>[1];

const START_GIT_MS = 5_000;

export function start(config: Config = {}): Promise<{
  port: number;
  db: DatabaseSync;
  board: Board;
  secret: string;
  launch: (o: Launch) => ReturnType<typeof launch>;
  close: () => Promise<void>;
}> {
  const { host, port } = validateConfig(config);
  const repo = config.repo ?? process.cwd();
  const secret = config.secret ?? randomBytes(32).toString('hex');
  const budget: GitCap = { ms: START_GIT_MS, spent: false };
  let at = performance.now();
  const step = <T>(name: string, f: () => T): T => {
    try {
      return gitWithin(budget, f);
    } finally {
      const now = performance.now();
      console.error(`[start] ${name} ${Math.round(now - at)}`);
      at = now;
    }
  };
  step('data home', () => dataHome());
  if (gone(repo)) throw new Error(`project folder ${repo} does not exist: it was deleted or moved`);
  const ignoreGrew = step('gitignore', () => onReadOnly('Project folder', repo, () => innerGitignore(repo)));
  const db = step('db', () => openDb(repo));
  let brain: DatabaseSync;
  try {
    brain = step('brain', () => openGlobalBrain());
  } catch (e) {
    db.close();
    throw e;
  }
  const templates = step('templates', () => initTemplates(repo));
  step('projects', () => {
    try {
      addProject(repo); // Settings → Projects lists every repo a board has run on
    } catch (e) {
      console.error(`projects.json not updated: ${(e as Error).message}`); // stderr: stdout's first line is the handshake
    }
  });
  let self = '';
  const board: Board = { db, brain, repo, port: 0, shellId: config.shellId ?? null, shell: config.shell, starting: true };
  step('git init', () => {
    try {
      initRepo(repo); // a plain folder becomes a local repo with one commit (docs/ARCHITECTURE.md → Daemon lifetime)
    } catch (e) {
      board.gitError = (e as Error).message;
      console.error(`[git] ${board.gitError}`);
    }
  });
  const server = createServer((req, res) => {
    handle(board, self, secret, req, res).catch(() => send(res, 500, 'internal error'));
  });

  // /pty/<key>: a session's terminal for xterm.js (key = run id, or minus the grant id for a brainstorm). Output goes out as text frames, starting with the scrollback so far.
  // In: JSON `{"data": "..."}` is typed into the pty, `{"resize": [cols, rows]}` resizes it. A browser always sends
  // Origin on a websocket, so here it is required, not optional.
  // /events: board events for the UI, one JSON text frame each: `{"sound": "ding" | "chord" | "done", "ticket": n}`, or
  // `{"ticket": n | null}` when that ticket (or, for null, the set of live sessions) changed. Nothing comes in.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 16 });
  let watchers = 0;
  let nap: NodeJS.Timeout | undefined;
  const doze = () => {
    if (sessions.size || watchers) {
      clearTimeout(nap);
      nap = undefined;
      return;
    }
    if (nap || !config.shell || board.closing) return;
    let minutes: number;
    try {
      minutes = readConfig('settings', repo).sleepAfterMinutes;
    } catch {
      return;
    }
    if (minutes > 0) nap = setTimeout(() => { if (!sessions.size && !watchers && !board.closing) tellShell('close', repo); }, minutes * 60_000).unref();
  };
  const sized = (r: unknown): r is [number, number] => Array.isArray(r) && r.length === 2 && r.every((n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) < 1000);
  const attach = (ws: WebSocket, s: Session, size?: [number, number]) => {
    if (size) s.pty.resize(size[0], size[1]);
    ws.send(s.scrollback());
    const out = s.pty.onData((d) => ws.send(d));
    const exit = s.pty.onExit(() => ws.close());
    let line = '';
    let pasting = false;
    ws.on('error', () => ws.terminate());
    ws.on('message', (m) => {
      try {
        const msg = JSON.parse(String(m));
        if (typeof msg.data === 'string') {
          s.pty.write(msg.data);
          // ponytail: the line is rebuilt from keys, so history recall or arrow-key edits can differ from what was sent; upgrade is reading the next user entry in the transcript.
          const keys = msg.data.replace(/\x1b\[(20[01])~|\x1b\[M[\s\S]{0,3}|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P_^X][^\x1b]*(?:\x1b\\)?|\x1bO?.?/gs, (_: string, p?: string) => p === '200' ? '\ue000' : p === '201' ? '\ue001' : '');
          for (const ch of keys) {
            if (ch === '\ue000' || ch === '\ue001') pasting = ch === '\ue000';
            else if (pasting && ch < ' ') line += ' ';
            else if (ch === '\r') {
              typed(board, s, line);
              line = '';
            } else if (ch === '\x7f' || ch === '\b') line = line.slice(0, -1);
            else if (ch >= ' ') line += ch;
          }
        } else if (sized(msg.resize)) {
          s.pty.resize(msg.resize[0], msg.resize[1]);
        }
      } catch {
        // not JSON: ignored
      }
    });
    ws.on('close', () => {
      out.dispose();
      exit.dispose();
    });
  };
  const agent = (id: number) => sessionsOf(id).find((x) => !x.outcome && x.exitCode === undefined);
  const watch = (ws: WebSocket, id: number) => {
    let size: [number, number] | undefined;
    const w = watchSetup(id, (d) => ws.send(d));
    if (!w) {
      const s = agent(id);
      return s ? attach(ws, s) : ws.close();
    }
    const sizer = (m: unknown) => {
      try {
        const r = JSON.parse(String(m)).resize;
        if (sized(r)) size = r;
      } catch {
        return;
      }
    };
    ws.send(w.text);
    ws.on('error', () => ws.terminate());
    ws.on('message', sizer);
    ws.on('close', w.off);
    void w.closed.then(() => {
      w.off();
      ws.off('message', sizer);
      if (ws.readyState !== ws.OPEN) return;
      const s = agent(id);
      if (s) attach(ws, s, size);
      else ws.close();
    });
  };
  server.on('upgrade', (req, socket, head) => {
    const s = sessions.get(Number(/^\/pty\/(-?\d+)$/.exec(req.url ?? '')?.[1]));
    const setup = Number(/^\/pty\/setup\/(\d+)$/.exec(req.url ?? '')?.[1]);
    if (!req.headers.origin || !sameOrigin(req, self) || !(s || setup || req.url === '/events')) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (!authed(req, secret)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    if (setup) {
      wss.handleUpgrade(req, socket, head, (ws) => watch(ws, setup));
      return;
    }
    if (!s) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const forward = (e: unknown) => ws.send(JSON.stringify(e));
        events.on('event', forward).on('change', forward);
        watchers++;
        doze();
        ws.on('error', () => ws.terminate());
        ws.on('close', () => {
          events.off('event', forward).off('change', forward);
          watchers--;
          doze();
        });
      });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(ws, s));
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, async () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return fail(new Error('no address'));
      self = `${LOOPBACK}:${addr.port}`;
      board.port = addr.port;
      step('listen', () => {});
      const unregister = step('register', () => register(repo, addr.port, board.shellId ?? null)); // Start → Projects on the other boards sees this one running
      const count = () => {
        countBoard(sessions.size, (db.prepare("SELECT (SELECT count(*) FROM tickets WHERE needs_human = 1) + (SELECT count(*) FROM board_requests WHERE status = 'pending') AS n").get() as { n: number }).n);
        doze();
      };
      events.on('change', count);
      count();
      config.listening?.(addr.port, board);
      const later = () => new Promise<void>((r) => setImmediate(r));
      await later();
      step('file mode', () => {
        try {
          guardFileMode(repo);
        } catch (e) {
          console.error(`[git] core.fileMode not set: ${(e as Error).message}`);
        }
      });
      step('template commit', () => {
        if (board.gitError) return;
        try {
          commitPaths(repo, templates, 'Update the board prompt templates to the shipped defaults');
        } catch (e) {
          console.error(`[git] template defaults not committed: ${(e as Error).message}`);
        }
      });
      step('gitignore commit', () => {
        if (board.gitError || !ignoreGrew) return;
        try {
          commitPaths(repo, ['.kanban95/.gitignore'], 'Ignore the board state files added to .kanban95/.gitignore');
        } catch (e) {
          console.error(`[git] .kanban95/.gitignore not committed: ${(e as Error).message}`);
        }
      });
      step('rev-parse', () => {
        try {
          board.startCommit = git(repo, 'rev-parse', '--verify', '-q', 'HEAD');
        } catch { /* no commits yet: nothing can be stale */ }
      });
      await later();
      // Janitor and recovery on start, the janitor again once a day (docs/LIFECYCLE.md).
      step('janitor', () => sweep(board).catch(() => {}));
      void countUnpushed(board); // the status bar's "N commits not pushed"
      await later();
      step('release', () => releasePending(board));
      step('recover', () => recover(board));
      step('recording', () => loadPaused(board));
      board.starting = false;
      step('tick', () => tick(board)); // the runner picks up where it was
      const daily = setInterval(() => sweep(board).catch(() => {}), SWEEP_MS).unref();
      const unwatch = watchSilence(board);
      const stopMemoryLog = startMemoryLog(repo, () => sessions.values());
      ok({
        port: addr.port,
        db,
        board,
        secret,
        launch: (o) => launch(board, o),
        close: async () => {
          board.closing = true; // nothing new is spawned from here on
          clearInterval(daily);
          unwatch();
          clearTimeout(nap);
          await halt();
          await killAll(); // run rows and exit flags are written before the db closes
          await idle(); // and every queued merge has finished
          stopMemoryLog();
          for (const c of wss.clients) c.terminate();
          const closed = new Promise<void>((r) => server.close(() => r()));
          // A keep-alive or preconnected socket the browser still holds would keep close() waiting for the server's own timeouts
          // (30 s and more, seen with the UI tests in parallel).
          server.closeAllConnections();
          await closed;
          db.close();
          events.off('change', count);
          unregister();
          brain.close();
        },
      });
    });
  });
}

export function startSetup(config: Config & { done: (repo?: string) => void }): Promise<{ port: number; secret: string; close: () => Promise<void> }> {
  const { host, port } = validateConfig(config);
  const secret = config.secret ?? randomBytes(32).toString('hex');
  let self = '';
  const server = createServer((req, res) => {
    handle(null, self, secret, req, res, config).catch(() => send(res, 500, 'internal error'));
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return fail(new Error('no address'));
      self = `${LOOPBACK}:${addr.port}`;
      ok({
        port: addr.port,
        secret,
        close: () => {
          const closed = new Promise<void>((r) => server.close(() => r()));
          server.closeAllConnections();
          return closed;
        },
      });
    });
  });
}

if (import.meta.main) {
  // From the shell's environment, never argv (another process can read a command line). Dropped from ours at once so
  // nothing we spawn (git, hooks, agent CLIs) inherits it.
  const secret = process.env.KANBAN95_SECRET;
  const shell = process.env.KANBAN95_SHELL === '1';
  const shellId = /^\d+$/.test(process.env.KANBAN95_SHELL_ID ?? '') ? Number(process.env.KANBAN95_SHELL_ID) : null;
  delete process.env.KANBAN95_SECRET;
  delete process.env.KANBAN95_SHELL;
  delete process.env.KANBAN95_SHELL_ID;
  if (!secret || secret.length < 32) {
    console.error('KANBAN95_SECRET is missing or shorter than 32 characters: start the board through the shell (npm run dev)');
    process.exit(1);
  }
  const repo = missingHome() ? undefined : process.argv[2] ?? startupProject();
  const wanted = process.env.KANBAN95_PORT ? Number(process.env.KANBAN95_PORT) : 0;
  const handshake = (port: number) => console.log(`KANBAN95 port=${port}`);
  let leaving = false;
  // Restart board (POST /api/restart): the same shutdown as close(), so killed agents stay unflagged and recover() resumes
  // them, then exit 75, which the shell takes as "start me again" (docs/ARCHITECTURE.md -> Restart board).
  const listening = (port: number, board: Board) => {
    handshake(port);
    tellShell('repo', board.repo);
    board.shutdown = (code) => {
      if (leaving) return;
      leaving = true;
      // ponytail: a session whose pty never exits would hold close() forever; 15 s cap, a per-step timeout if that bites.
      setTimeout(() => process.exit(code), 15_000).unref();
      begun.then((s) => (s as Awaited<ReturnType<typeof start>>).close()).finally(() => process.exit(code));
    };
    // The parent (Tauri shell) holds our stdin. When it dies the pipe closes and we leave with it, agents' process trees first:
    // on Windows the shell's job object would end them too, on macOS nothing would.
    process.stdin.on('end', () => board.shutdown!(0));
    process.on('exit', () => rmSync(entryPath(process.pid), { force: true })); // the running entry, also without close()
    askForCheck(board);
  };
  const begun = Promise.resolve().then(() => (repo ? start({ secret, port: wanted, repo, shellId, shell, listening }) : startSetup({ secret, port: wanted, shell, done: () => process.exit(75) })));
  const started = await begun.catch((e) => {
    console.log((e as Error).message);
    process.exit(1);
  });
  if (!repo) {
    handshake(started.port);
    process.stdin.on('end', () => process.exit(0));
  }
  process.stdin.resume();
}
