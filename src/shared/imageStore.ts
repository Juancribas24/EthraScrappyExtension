import type { ExtractedImage } from './types';

const SEEN_IMAGES_KEY = 'ethra_seen_images';
const MAX_SEEN_ENTRIES = 5000;

interface SeenImageRegistry {
  urls: string[];
  hashes: string[];
}

export interface ImageDedupeSession {
  urls: Set<string>;
  hashes: Set<string>;
}

export interface SavedImageFile {
  filename: string;
  bytes: Uint8Array;
  mimeType: string;
}

export function createImageDedupeSession(): ImageDedupeSession {
  return {
    urls: new Set<string>(),
    hashes: new Set<string>(),
  };
}

async function getProjectSeenRegistry(projectId: string): Promise<SeenImageRegistry> {
  const res = await chrome.storage.local.get(SEEN_IMAGES_KEY);
  const map = (res[SEEN_IMAGES_KEY] as Record<string, SeenImageRegistry> | undefined) ?? {};
  const entry = map[projectId];
  return {
    urls: Array.isArray(entry?.urls) ? entry.urls : [],
    hashes: Array.isArray(entry?.hashes) ? entry.hashes : [],
  };
}

async function saveProjectSeenRegistry(
  projectId: string,
  registry: SeenImageRegistry,
): Promise<void> {
  const res = await chrome.storage.local.get(SEEN_IMAGES_KEY);
  const map = (res[SEEN_IMAGES_KEY] as Record<string, SeenImageRegistry> | undefined) ?? {};
  map[projectId] = {
    urls: registry.urls.slice(-MAX_SEEN_ENTRIES),
    hashes: registry.hashes.slice(-MAX_SEEN_ENTRIES),
  };
  await chrome.storage.local.set({ [SEEN_IMAGES_KEY]: map });
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function bytesToDataUrl(bytes: Uint8Array, mimeType = 'image/jpeg'): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

export function resolveImageExtension(mimeType: string, filenameHint?: string, url?: string): string {
  const validExts = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp', 'svg']);
  if (filenameHint) {
    const m = /\.([a-z0-9]{2,5})$/i.exec(filenameHint.trim());
    if (m && validExts.has(m[1].toLowerCase())) {
      return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    }
  }

  const mimeMap: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
  };
  const cleanMime = mimeType.split(';')[0].trim().toLowerCase();
  if (mimeMap[cleanMime]) return mimeMap[cleanMime];

  if (url) {
    try {
      const pathname = new URL(url).pathname;
      const m = /\.([a-z0-9]{2,5})$/i.exec(pathname);
      if (m && validExts.has(m[1].toLowerCase())) {
        return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
      }
    } catch {
      // ignore invalid URL
    }
  }

  return 'jpg';
}

function sanitizeImageBaseName(name: string): string {
  return name
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

export function buildImageFilename(
  chapterBase: string,
  index: number,
  ext: string,
  filenameHint?: string,
): string {
  const idxStr = String(index).padStart(2, '0');
  const hintBase = filenameHint ? sanitizeImageBaseName(filenameHint) : '';
  return hintBase
    ? `${chapterBase}_${idxStr}_${hintBase}.${ext}`
    : `${chapterBase}_img_${idxStr}.${ext}`;
}

function sanitizeMarkdownAlt(alt: string): string {
  return alt.replace(/[\r\n\[\]]+/g, ' ').trim() || 'image';
}

export function stripImagePlaceholders(text: string, images?: ExtractedImage[]): string {
  let out = text;
  if (images && images.length > 0) {
    for (const img of images) {
      out = out.split(`[[ETHRA_IMG:${img.id}]]`).join('');
    }
  }
  out = out.replace(/\[\[ETHRA_IMG:[^\]]+\]\]/g, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

export function renderImagePlaceholdersWithUrls(text: string, images?: ExtractedImage[]): string {
  let out = text;
  if (images && images.length > 0) {
    for (const img of images) {
      const md = `![${sanitizeMarkdownAlt(img.alt)}](${img.url})`;
      out = out.split(`[[ETHRA_IMG:${img.id}]]`).join(md);
    }
  }
  return out.replace(/\[\[ETHRA_IMG:[^\]]+\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

export async function processChapterImages(params: {
  projectId?: string;
  chapterBase: string;
  folderName?: string;
  text: string;
  images?: ExtractedImage[];
  saveImages: boolean;
  skipDuplicates: boolean;
  session?: ImageDedupeSession;
  persistSeen?: boolean;
}): Promise<{ text: string; savedImages: SavedImageFile[] }> {
  const {
    projectId,
    chapterBase,
    folderName,
    images,
    saveImages,
    skipDuplicates,
    session,
    persistSeen = Boolean(projectId && !session),
  } = params;

  if (!images || images.length === 0 || !saveImages) {
    return {
      text: stripImagePlaceholders(params.text, images),
      savedImages: [],
    };
  }

  let seenUrls: Set<string>;
  let seenHashes: Set<string>;

  if (session) {
    seenUrls = session.urls;
    seenHashes = session.hashes;
  } else if (projectId) {
    const reg = await getProjectSeenRegistry(projectId);
    seenUrls = new Set(reg.urls);
    seenHashes = new Set(reg.hashes);
  } else {
    seenUrls = new Set<string>();
    seenHashes = new Set<string>();
  }

  let outText = params.text;
  const savedImages: SavedImageFile[] = [];
  let registryDirty = false;

  for (const img of images) {
    const token = `[[ETHRA_IMG:${img.id}]]`;
    if (skipDuplicates && seenUrls.has(img.url)) {
      outText = outText.split(token).join('');
      continue;
    }

    try {
      const resp = await fetch(img.url);
      if (!resp.ok) {
        outText = outText.split(token).join('');
        continue;
      }

      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.byteLength === 0) {
        outText = outText.split(token).join('');
        continue;
      }

      const hash = await sha256Hex(bytes);
      if (skipDuplicates && seenHashes.has(hash)) {
        if (!seenUrls.has(img.url)) {
          seenUrls.add(img.url);
          registryDirty = true;
        }
        outText = outText.split(token).join('');
        continue;
      }

      seenUrls.add(img.url);
      seenHashes.add(hash);
      registryDirty = true;

      const mimeType = resp.headers.get('content-type')?.split(';')[0].trim() || 'image/jpeg';
      const ext = resolveImageExtension(mimeType, img.filenameHint, img.url);
      const filename = buildImageFilename(
        chapterBase,
        savedImages.length + 1,
        ext,
        img.filenameHint,
      );

      savedImages.push({ filename, bytes, mimeType });
      const cleanFolder = (folderName ?? '')
        .trim()
        .replace(/^\/+|\/+$/g, '')
        .replace(/\s+/g, '_');
      const imageUrl = cleanFolder
        ? `https://img.ethranovels.com/${cleanFolder}/${filename}`
        : `images/${filename}`;
      const mdRef = `![${sanitizeMarkdownAlt(img.alt)}](${imageUrl})`;
      outText = outText.split(token).join(mdRef);
    } catch {
      outText = outText.split(token).join('');
    }
  }

  if (persistSeen && projectId && registryDirty) {
    await saveProjectSeenRegistry(projectId, {
      urls: Array.from(seenUrls),
      hashes: Array.from(seenHashes),
    });
  }

  outText = outText.replace(/\[\[ETHRA_IMG:[^\]]+\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text: outText, savedImages };
}
