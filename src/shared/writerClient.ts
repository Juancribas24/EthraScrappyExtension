import type { ChapterPrefix } from './types';

const WRITER_URL = 'http://127.0.0.1:47821';

export interface WriterHealth {
  online: boolean;
  baseDir?: string;
}

export interface WriterScanResult {
  ok: boolean;
  exists: boolean;
  maxNum: number;
  nextNum: number;
  prefix: ChapterPrefix;
  path?: string;
}

export interface WriterWriteResult {
  ok: boolean;
  filename?: string;
  filePath?: string;
  nextNum?: number;
  prefix?: ChapterPrefix;
  error?: string;
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 800): Promise<T | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function getWriterHealth(): Promise<WriterHealth> {
  const data = await fetchJson<{ ok: boolean; baseDir?: string }>(`${WRITER_URL}/health`, undefined, 500);
  if (!data?.ok) return { online: false };
  return { online: true, baseDir: data.baseDir };
}

export async function setWriterBaseDir(baseDir: string): Promise<{ ok: boolean; baseDir?: string; error?: string }> {
  const data = await fetchJson<{ ok: boolean; baseDir?: string; error?: string }>(
    `${WRITER_URL}/config`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseDir }),
    },
    1500,
  );
  return data ?? { ok: false, error: 'Escritor local no conectado.' };
}

export async function scanWriterFolder(folder: string): Promise<WriterScanResult | null> {
  return fetchJson<WriterScanResult>(
    `${WRITER_URL}/scan?folder=${encodeURIComponent(folder)}`,
    undefined,
    800,
  );
}

export async function writeChapterViaLocalWriter(
  folder: string,
  title: string,
  text: string,
  filename?: string,
): Promise<WriterWriteResult | null> {
  const content = `${title.trim()}\n\n${text.trim()}\n`;
  return fetchJson<WriterWriteResult>(
    `${WRITER_URL}/write`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder, filename, content }),
    },
    2000,
  );
}
