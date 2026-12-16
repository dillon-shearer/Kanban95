import { spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export type Deliverable = { folder: string; ticket_id: number | null; title: string; merged_at: string };
export type Listed = Deliverable & { name: string; exists: boolean; openable: boolean; image: boolean };

export const IMAGE: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
const OPENABLE = new Set([...Object.keys(IMAGE), '.html', '.htm', '.pdf', '.txt', '.md', '.csv', '.docx', '.xlsx', '.pptx']);

const PUT = `INSERT INTO deliverables (folder, ticket_id, title, merged_at) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ON CONFLICT (folder) DO UPDATE SET ticket_id = excluded.ticket_id, title = excluded.title, merged_at = excluded.merged_at`;
const firstLine = (title: string) => title.split(/\r?\n/)[0].trim();

export function postDeliverable(db: DatabaseSync, folder: string, ticketId: number | null, title: string): Deliverable {
  if (!isAbsolute(folder)) throw new Error(`${folder} is not an absolute path`);
  const path = resolve(folder);
  if (!existsSync(path)) throw new Error(`${path} does not exist`);
  db.prepare(PUT).run(path, ticketId, firstLine(title));
  return db.prepare('SELECT folder, ticket_id, title, merged_at FROM deliverables WHERE folder = ?').get(path) as Deliverable;
}

function realFile(path: string, types: Set<string>): string | null {
  try {
    const real = realpathSync(path);
    const ok = (p: string) => types.has(extname(p).toLowerCase());
    return ok(path) && ok(real) && statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

export function listDeliverables(db: DatabaseSync, repo: string): Listed[] {
  const rows = db.prepare('SELECT folder, ticket_id, title, merged_at FROM deliverables ORDER BY merged_at DESC, folder').all() as Deliverable[];
  return rows.map((d) => {
    const path = resolve(repo, d.folder);
    return { ...d, name: basename(path), exists: existsSync(path), openable: realFile(path, OPENABLE) !== null, image: realFile(path, new Set(Object.keys(IMAGE))) !== null };
  });
}

export const dismissDeliverable = (db: DatabaseSync, folder: string) => Number(db.prepare('DELETE FROM deliverables WHERE folder = ?').run(folder).changes) > 0;

function entryPath(db: DatabaseSync, repo: string, folder: string): string {
  if (!db.prepare('SELECT 1 FROM deliverables WHERE folder = ?').get(folder)) throw new Error(`no Inbox entry for ${folder}`);
  const path = resolve(repo, folder);
  if (!existsSync(path)) throw new Error(isAbsolute(folder) ? `${folder} no longer exists` : `${folder} no longer exists in the main checkout`);
  return path;
}

export function deliverableImage(db: DatabaseSync, repo: string, folder: string): { file: string; type: string } | null {
  let path: string;
  try {
    path = entryPath(db, repo, folder);
  } catch {
    return null;
  }
  const file = realFile(path, new Set(Object.keys(IMAGE)));
  return file ? { file, type: IMAGE[extname(file).toLowerCase()] } : null;
}

export function openDeliverable(db: DatabaseSync, repo: string, folder: string, file = false): void {
  const path = entryPath(db, repo, folder);
  let target: string;
  if (file) {
    const real = realFile(path, OPENABLE);
    if (!real) throw new Error(`${basename(path)} is not a type Open file may open`);
    target = real;
  } else {
    target = statSync(path).isDirectory() ? path : dirname(path);
  }
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const win = process.platform === 'win32';
  const child = spawn(cmd, [win ? `"${target}"` : target], { detached: true, stdio: 'ignore', ...(win && { windowsVerbatimArguments: true }) });
  child.once('error', (e) => console.error('[deliverables]', e.message));
  child.unref();
}
