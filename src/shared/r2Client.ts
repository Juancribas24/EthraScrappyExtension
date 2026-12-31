import type { R2Config } from './types';

const R2_CONFIG_KEY = 'ethra_r2_config';

export const DEFAULT_R2_CONFIG: R2Config = {
  accountId: '',
  bucketName: '',
  accessKeyId: '',
  secretAccessKey: '',
  publicBaseUrl: 'https://img.ethranovels.com',
  convertToWebp: true,
  webpQuality: 0.9,
};

export async function getR2Config(): Promise<R2Config> {
  const res = await chrome.storage.local.get(R2_CONFIG_KEY);
  const stored = (res[R2_CONFIG_KEY] as Partial<R2Config> | undefined) ?? {};
  return {
    ...DEFAULT_R2_CONFIG,
    ...stored,
    publicBaseUrl: (stored.publicBaseUrl ?? DEFAULT_R2_CONFIG.publicBaseUrl).trim() || DEFAULT_R2_CONFIG.publicBaseUrl,
    webpQuality:
      typeof stored.webpQuality === 'number' && stored.webpQuality >= 0.1 && stored.webpQuality <= 1
        ? stored.webpQuality
        : DEFAULT_R2_CONFIG.webpQuality,
  };
}

export async function saveR2Config(config: R2Config): Promise<void> {
  await chrome.storage.local.set({
    [R2_CONFIG_KEY]: {
      ...config,
      accountId: config.accountId.trim(),
      bucketName: config.bucketName.trim(),
      accessKeyId: config.accessKeyId.trim(),
      secretAccessKey: config.secretAccessKey.trim(),
      publicBaseUrl: (config.publicBaseUrl.trim() || DEFAULT_R2_CONFIG.publicBaseUrl).replace(/\/+$/, ''),
    },
  });
}

export function isR2Configured(config: R2Config): boolean {
  return Boolean(
    config.accountId.trim() &&
      config.bucketName.trim() &&
      config.accessKeyId.trim() &&
      config.secretAccessKey.trim(),
  );
}

export function sanitizeR2Folder(folderName?: string): string {
  return (folderName ?? '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\s+/g, '_');
}

export function replaceExtWithWebp(filename: string): string {
  if (/\.[a-z0-9]{2,5}$/i.test(filename)) {
    return filename.replace(/\.[a-z0-9]{2,5}$/i, '.webp');
  }
  return `${filename}.webp`;
}

export async function convertImageBytesToWebp(
  bytes: Uint8Array,
  mimeType: string,
  quality = 0.9,
): Promise<{ bytes: Uint8Array; mimeType: string; converted: boolean }> {
  const cleanMime = mimeType.split(';')[0].trim().toLowerCase();
  if (cleanMime === 'image/webp' || cleanMime === 'image/svg+xml' || cleanMime === 'image/gif') {
    return { bytes, mimeType: cleanMime || mimeType, converted: false };
  }

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: cleanMime || 'image/png' });

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const width = bitmap.width;
    const height = bitmap.height;

    let webpBlob: Blob | null = null;
    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0);
        webpBlob = await canvas.convertToBlob({ type: 'image/webp', quality });
      }
    }

    if (!webpBlob && typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0);
        webpBlob = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob((b) => resolve(b), 'image/webp', quality),
        );
      }
    }

    if (!webpBlob) {
      return { bytes, mimeType, converted: false };
    }

    const outBuf = await webpBlob.arrayBuffer();
    return {
      bytes: new Uint8Array(outBuf),
      mimeType: 'image/webp',
      converted: true,
    };
  } catch {
    return { bytes, mimeType, converted: false };
  } finally {
    bitmap?.close();
  }
}

function toHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256HexBytes(data: Uint8Array | string): Promise<string> {
  const encoded = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(encoded);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return toHex(digest);
}

async function hmacSha256(key: ArrayBuffer | Uint8Array, message: string): Promise<ArrayBuffer> {
  const keyBytes = key instanceof Uint8Array ? key : new Uint8Array(key);
  const keyCopy = new Uint8Array(keyBytes.byteLength);
  keyCopy.set(keyBytes);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyCopy.buffer,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const msgBytes = new TextEncoder().encode(message);
  return crypto.subtle.sign('HMAC', cryptoKey, msgBytes);
}

function encodeS3Key(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export interface R2UploadResult {
  ok: boolean;
  key: string;
  publicUrl: string;
  sizeBytes?: number;
  error?: string;
}

export async function uploadToR2(params: {
  config: R2Config;
  key: string;
  bytes: Uint8Array;
  contentType: string;
}): Promise<R2UploadResult> {
  const { config, bytes, contentType } = params;
  const cleanKey = params.key.replace(/^\/+/, '');
  const basePublic = (config.publicBaseUrl.trim() || DEFAULT_R2_CONFIG.publicBaseUrl).replace(/\/+$/, '');
  const publicUrl = `${basePublic}/${encodeS3Key(cleanKey)}`;

  if (!isR2Configured(config)) {
    return {
      ok: false,
      key: cleanKey,
      publicUrl,
      error: 'Faltan credenciales de Cloudflare R2 (configúralas en el Panel).',
    };
  }

  try {
    const accountId = config.accountId.trim();
    const bucket = config.bucketName.trim();
    const accessKeyId = config.accessKeyId.trim();
    const secretAccessKey = config.secretAccessKey.trim();

    const host = `${accountId}.r2.cloudflarestorage.com`;
    const canonicalUri = `/${encodeURIComponent(bucket)}/${encodeS3Key(cleanKey)}`;
    const endpoint = `https://${host}${canonicalUri}`;

    const { amzDate, dateStamp } = formatAmzDate(new Date());
    const region = 'auto';
    const service = 's3';
    const payloadHash = await sha256HexBytes(bytes);

    const canonicalHeaders =
      `content-type:${contentType}\n` +
      `host:${host}\n` +
      `x-amz-content-sha256:${payloadHash}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

    const canonicalRequest = [
      'PUT',
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      await sha256HexBytes(canonicalRequest),
    ].join('\n');

    const kDate = await hmacSha256(new TextEncoder().encode(`AWS4${secretAccessKey}`), dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, service);
    const kSigning = await hmacSha256(kService, 'aws4_request');
    const signature = toHex(await hmacSha256(kSigning, stringToSign));

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const bodyCopy = new Uint8Array(bytes.byteLength);
    bodyCopy.set(bytes);

    const resp = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        Authorization: authorization,
      },
      body: bodyCopy.buffer,
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      return {
        ok: false,
        key: cleanKey,
        publicUrl,
        error: `Error R2 HTTP ${resp.status}: ${errText.slice(0, 180) || resp.statusText}`,
      };
    }

    return {
      ok: true,
      key: cleanKey,
      publicUrl,
      sizeBytes: bytes.byteLength,
    };
  } catch (err) {
    return {
      ok: false,
      key: cleanKey,
      publicUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
