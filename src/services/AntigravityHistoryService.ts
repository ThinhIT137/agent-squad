import { copyFile, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vscode from 'vscode';

type Row = Record<string, unknown>;
interface Database {
  prepare(sql: string): { all(...args: (string | number)[]): Row[]; iterate(...args: (string | number)[]): Iterable<Row> };
  close(): void;
}
type DatabaseConstructor = new (file: string, options: { readOnly: boolean }) => Database;

const profiles = [
  ['antigravity-cli', 'Antigravity CLI'],
  ['antigravity-ide', 'Antigravity IDE'],
  ['antigravity', 'Antigravity App'],
] as const;

export interface AntigravityChat {
  id: string;
  title: string;
  source: typeof profiles[number][1];
  date: number;
  file?: string;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function sqlite(): DatabaseConstructor {
  try {
    return (require('node:sqlite') as { DatabaseSync: DatabaseConstructor }).DatabaseSync;
  } catch {
    throw new Error('Antigravity history requires a VS Code version with SQLite support in its extension host.');
  }
}

async function query<T>(file: string, action: (database: Database) => T): Promise<T> {
  const DatabaseSync = sqlite();
  const read = (path: string) => {
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      return action(database);
    } finally {
      database.close();
    }
  };
  try {
    return read(file);
  } catch (error) {
    // Read-only connections can still need a writable directory for SQLite WAL locking.
    if (![8, 10, 14].includes(((error as { errcode?: number }).errcode ?? 0) & 255)) {
      throw error;
    }
    const temp = await mkdtemp(join(tmpdir(), 'glassbox-agy-'));
    const snapshot = join(temp, 'conversation.db');
    try {
      await copyFile(file, snapshot);
      try {
        await copyFile(file + '-wal', snapshot + '-wal');
      } catch (walError) {
        if (!missing(walError)) throw walError;
      }
      return read(snapshot);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true });

function* protobufFields(bytes: Uint8Array): Generator<{ field: number; bytes: Uint8Array }> {
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let index = 0; index < 10 && offset < bytes.length; index++) {
      const byte = bytes[offset++];
      value += (byte & 127) * 128 ** index;
      if (byte < 128) return value;
    }
    throw new Error('Invalid protobuf varint');
  };
  while (offset < bytes.length) {
    const key = varint();
    switch (key % 8) {
      case 0: varint(); break;
      case 1: offset += 8; break;
      case 2: {
        const length = varint();
        if (length > bytes.length - offset) throw new Error('Invalid protobuf field length');
        yield { field: Math.floor(key / 8), bytes: bytes.subarray(offset, offset + length) };
        offset += length;
        break;
      }
      case 5: offset += 4; break;
      default: throw new Error('Unknown protobuf wire type');
    }
  }
}

function protobufBytes(bytes: Uint8Array, field: number): Uint8Array | undefined {
  for (const item of protobufFields(bytes)) {
    if (item.field === field) return item.bytes;
  }
  return undefined;
}

function chatMessage(row: Row): AntigravityMessage | undefined {
  const blob = row.step_payload;
  if (!(blob instanceof Uint8Array) || row.step_format !== 0) return undefined;
  // Antigravity SQLite trajectory steps preserve the protobuf field numbers.
  // Use only the visible user input and assistant response fields.
  try {
    const user = row.step_type === 14;
    const message = protobufBytes(blob, user ? 19 : 20);
    if (!message) return undefined;
    const bytes = user ? protobufBytes(message, 2) : protobufBytes(message, 1) ?? protobufBytes(message, 8);
    const text = bytes ? decoder.decode(bytes).trim() : '';
    const uploads: string[] = [];
    if (user) {
      for (const attachment of protobufFields(message)) {
        if (attachment.field !== 9) continue;
        try {
          const reference = protobufBytes(attachment.bytes, 5);
          if (reference) uploads.push(decoder.decode(reference));
        } catch {
          // A malformed attachment does not affect the text message.
        }
      }
    }
    return text || uploads.length ? { user, text, uploads } : undefined;
  } catch {
    return undefined;
  }
}

const textSteps = 'SELECT step_type, step_format, step_payload FROM steps';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function shortTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 100 ? line.slice(0, 97) + '…' : line;
}

export async function listAntigravityChats(): Promise<{ chats: AntigravityChat[]; warnings: string[] }> {
  sqlite();
  const chats = new Map<string, AntigravityChat>();
  const warnings: string[] = [];
  for (const [profile, source] of profiles) {
    const root = join(homedir(), '.gemini', profile);
    const summaries = new Map<string, Row>();
    try {
      const index = join(root, 'conversation_summaries.db');
      await stat(index);
      for (const row of await query(index, db => db.prepare(
        'SELECT conversation_id, title, preview, last_modified_time FROM conversation_summaries',
      ).all())) {
        if (typeof row.conversation_id === 'string' && uuid.test(row.conversation_id)) {
          summaries.set(row.conversation_id, row);
        }
      }
    } catch (error) {
      if (!missing(error)) warnings.push(source + ': some conversation titles could not be read.');
    }
    const directory = join(root, 'conversations');
    let files: string[] = [];
    try {
      files = await readdir(directory);
    } catch (error) {
      if (!missing(error)) warnings.push(source + ': conversation files could not be listed.');
    }
    const ids = new Set([...summaries.keys(), ...files.filter(name =>
      name.endsWith('.db') && uuid.test(name.slice(0, -3))).map(name => name.slice(0, -3))]);
    for (const id of ids) {
      const summary = summaries.get(id);
      const title = typeof summary?.title === 'string' ? summary.title.trim() : '';
      const file = files.includes(id + '.db') ? join(directory, id + '.db') : undefined;
      let date = typeof summary?.last_modified_time === 'string' ? Date.parse(summary.last_modified_time) : 0;
      let fallback = '';
      if (file) {
        try {
          if (!date) date = Math.max((await stat(file)).mtimeMs, await stat(file + '-wal').then(x => x.mtimeMs, () => 0));
          if (!title) {
            fallback = await query(file, db => {
              for (const row of db.prepare(textSteps + ' WHERE step_type=14 ORDER BY idx').iterate()) {
                const text = chatMessage(row)?.text;
                if (text) return text;
              }
              return '';
            });
          }
        } catch {
          // Keep the conversation addressable even when another app is writing it.
        }
      }
      const text = title || fallback || (typeof summary?.preview === 'string' ? summary.preview.trim() : '');
      const chat = { id, source, file, date: date || 0, title: shortTitle(text) || 'Untitled · ' + id.slice(0, 8) };
      const previous = chats.get(id);
      if (!previous || (file && (!previous.file || chat.date > previous.date))) chats.set(id, chat);
    }
  }
  return { chats: [...chats.values()].sort((a, b) => b.date - a.date), warnings };
}

export interface AntigravityMessage {
  user: boolean;
  text: string;
  uploads: string[];
}

export async function readAntigravityChat(chat: AntigravityChat): Promise<AntigravityMessage[]> {
  if (!chat.file) {
    throw new Error('Only the index entry exists locally for this Antigravity conversation.');
  }
  const messages = await query(chat.file, db => {
    const entries: AntigravityMessage[] = [];
    for (const row of db.prepare(textSteps + ' WHERE step_type IN (14, 15) ORDER BY idx').iterate()) {
      const message = chatMessage(row);
      if (message) entries.push(message);
    }
    return entries;
  });
  if (!messages.length) throw new Error('This conversation has no readable local chat messages.');
  return messages;
}

export async function resolveChatImage(chat: AntigravityChat, reference: string): Promise<vscode.Uri | undefined> {
  if (!chat.file) return undefined;
  try {
    const brain = await realpath(join(dirname(dirname(chat.file)), 'brain'));
    const path = reference.startsWith('file:') ? fileURLToPath(reference) : reference;
    const name = basename(path);
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(extname(name))) return undefined;
    const expected = join(brain, chat.id, '.user_uploaded', name);
    for (const candidate of new Set([expected, path])) {
      try {
        const actual = await realpath(candidate);
        const parts = relative(brain, actual).split(/[\\/]/);
        if (parts.length === 3 && uuid.test(parts[0]) && parts[1] === '.user_uploaded'
          && parts[2] === name && (await stat(actual)).isFile()) {
          return vscode.Uri.file(actual);
        }
      } catch {
        // The saved upload can be absent on this machine.
      }
    }
  } catch {
    // The conversation can exist without a local brain directory.
  }
  return undefined;
}
