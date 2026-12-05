import type { ExtractResult, PickedSelectorInfo, RuntimeMessage, SiteProfile } from '../shared/types';

declare global {
  interface Window {
    __ethraScrappyLoaded?: boolean;
  }
}

function normalizeWhitespace(input: string): string {
  return input
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function querySelectorDeep(root: Document | ShadowRoot | Element, selector: string): Element | null {
  try {
    const direct = root.querySelector(selector);
    if (direct) return direct;
  } catch {
    return null;
  }

  const elements = root.querySelectorAll('*');
  for (const el of elements) {
    if (el.shadowRoot) {
      const found = querySelectorDeep(el.shadowRoot, selector);
      if (found) return found;
    }
  }
  return null;
}

function queryFirst(selectorsCsv: string): Element | null {
  const parts = selectorsCsv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sel of parts) {
    const el = querySelectorDeep(document, sel);
    if (el) return el;
  }
  return null;
}

function extractFromDocument(profile: SiteProfile, includeHtml = false): ExtractResult {
  try {
    const titleEl = profile.titleSelector ? queryFirst(profile.titleSelector) : null;
    const title = normalizeWhitespace(titleEl?.textContent ?? document.title ?? 'Sin título');

    const contentEl = profile.contentSelector ? queryFirst(profile.contentSelector) : document.body;
    if (!contentEl) {
      return {
        ok: false,
        url: location.href,
        title,
        text: '',
        nextUrl: null,
        hasNextElement: false,
        error: `No se encontró el selector de contenido: ${profile.contentSelector}`,
      };
    }

    const clone = contentEl.cloneNode(true) as HTMLElement;
    for (const excl of profile.excludeSelectors) {
      const trimmed = excl.trim();
      if (!trimmed) continue;
      try {
        clone.querySelectorAll(trimmed).forEach((node) => node.remove());
      } catch {
        // Ignore invalid exclude selector
      }
    }

    let text = '';
    if (profile.extractMode === 'html') {
      text = clone.innerHTML.trim();
    } else if (profile.extractMode === 'paragraphs') {
      const blocks = Array.from(clone.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote'));
      const lines = blocks
        .map((el) => normalizeWhitespace(el.textContent ?? ''))
        .filter((line) => line.length > 0);

      if (lines.length > 0) {
        if (title && lines[0] === title) {
          lines.shift();
        }
        text = lines.join('\n\n');
      } else {
        text = normalizeWhitespace(clone.innerText ?? clone.textContent ?? '');
      }
    } else {
      text = normalizeWhitespace(clone.innerText ?? clone.textContent ?? '');
    }

    if (profile.extractMode !== 'html' && title) {
      const split = text.split('\n');
      if (split[0]?.trim() === title) {
        text = split.slice(1).join('\n').trim();
      }
    }

    let nextUrl: string | null = null;
    let hasNextElement = false;
    if (profile.nextSelector) {
      const nextEl = queryFirst(profile.nextSelector);
      const isDisabled =
        nextEl?.getAttribute('aria-disabled') === 'true' ||
        (nextEl as HTMLButtonElement | null)?.disabled === true;
      if (nextEl && !isDisabled) {
        hasNextElement = true;
        const anchor =
          nextEl.tagName.toLowerCase() === 'a'
            ? (nextEl as HTMLAnchorElement)
            : (nextEl.querySelector('a[href]') as HTMLAnchorElement | null);
        if (anchor?.href && !anchor.href.startsWith('javascript:')) {
          nextUrl = anchor.href;
        }
      }
    }

    return {
      ok: true,
      url: location.href,
      title,
      text,
      html: includeHtml ? clone.innerHTML : undefined,
      nextUrl,
      hasNextElement,
    };
  } catch (err) {
    return {
      ok: false,
      url: location.href,
      title: document.title,
      text: '',
      nextUrl: null,
      hasNextElement: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildCssSelector(el: Element): string {
  if (el.id && /^[a-zA-Z_][\w-]*$/.test(el.id)) {
    return `#${el.id}`;
  }

  const parts: string[] = [];
  let current: Element | null = el;
  let depth = 0;

  while (current && current.nodeType === Node.ELEMENT_NODE && depth < 4) {
    const tag = current.tagName.toLowerCase();
    if (tag === 'html' || tag === 'body') break;

    if (current.id && /^[a-zA-Z_][\w-]*$/.test(current.id)) {
      parts.unshift(`#${current.id}`);
      break;
    }

    const classes = Array.from(current.classList)
      .filter((c) => c && !c.startsWith('ethra-') && /^[a-zA-Z_][\w-]*$/.test(c))
      .slice(0, 2);

    let segment = tag;
    if (classes.length > 0) {
      segment += `.${classes.join('.')}`;
    } else if (current.parentElement) {
      const siblings = Array.from(current.parentElement.children).filter(
        (s) => s.tagName === current?.tagName,
      );
      if (siblings.length > 1) {
        const index = siblings.indexOf(current) + 1;
        segment += `:nth-of-type(${index})`;
      }
    }

    parts.unshift(segment);
    if (classes.length > 0) {
      try {
        if (document.querySelectorAll(parts.join(' > ')).length === 1) break;
      } catch {
        // continue
      }
    }

    current = current.parentElement;
    depth++;
  }

  return parts.join(' > ') || el.tagName.toLowerCase();
}

function startVisualPicker(targetField?: string): void {
  const existing = document.getElementById('ethra-picker-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'ethra-picker-overlay';
  Object.assign(overlay.style, {
    position: 'fixed',
    pointerEvents: 'none',
    border: '2px solid #6366f1',
    backgroundColor: 'rgba(99, 102, 241, 0.14)',
    borderRadius: '4px',
    zIndex: '2147483646',
    transition: 'all 60ms ease-out',
    display: 'none',
  });

  const badge = document.createElement('div');
  badge.id = 'ethra-picker-badge';
  Object.assign(badge.style, {
    position: 'fixed',
    pointerEvents: 'none',
    backgroundColor: '#1e1b4b',
    color: '#ffffff',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: '12px',
    padding: '4px 8px',
    borderRadius: '6px',
    boxShadow: '0 4px 12px rgba(0,0,0,0.25)',
    zIndex: '2147483647',
    maxWidth: '420px',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    display: 'none',
  });

  document.documentElement.appendChild(overlay);
  document.documentElement.appendChild(badge);

  let currentTarget: Element | null = null;

  const cleanup = () => {
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    overlay.remove();
    badge.remove();
  };

  const onMove = (e: MouseEvent) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || el === overlay || el === badge) return;
    currentTarget = el;
    const rect = el.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.top = `${rect.top}px`;
    overlay.style.left = `${rect.left}px`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;

    const sel = buildCssSelector(el);
    badge.textContent = `${sel} (Click para elegir | Esc para cancelar)`;
    badge.style.display = 'block';
    badge.style.top = `${Math.max(8, rect.top - 30)}px`;
    badge.style.left = `${Math.max(8, Math.min(window.innerWidth - 320, rect.left))}px`;
  };

  const onClick = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const target = currentTarget ?? (e.target as Element | null);
    if (target) {
      const info: PickedSelectorInfo = {
        selector: buildCssSelector(target),
        tagName: target.tagName.toLowerCase(),
        sampleText: normalizeWhitespace(target.textContent ?? '').slice(0, 140),
        url: location.href,
        pickedAt: Date.now(),
      };
      chrome.runtime.sendMessage({
        type: 'PICKER_RESULT',
        info,
        targetField,
      } satisfies RuntimeMessage);
    }
    cleanup();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cleanup();
    }
  };

  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKeyDown, true);
}

if (!window.__ethraScrappyLoaded) {
  window.__ethraScrappyLoaded = true;

  chrome.runtime.onMessage.addListener((msg: RuntimeMessage, _sender, sendResponse) => {
    if (msg.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'EXTRACT_PAGE') {
      const result = extractFromDocument(msg.profile, msg.includeHtml);
      sendResponse(result);
      return false;
    }

    if (msg.type === 'START_PICKER') {
      startVisualPicker(msg.targetField);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'CLICK_NEXT') {
      const el = queryFirst(msg.selector) as HTMLElement | null;
      const isDisabled =
        el?.getAttribute('aria-disabled') === 'true' ||
        (el as HTMLButtonElement | null)?.disabled === true;
      if (el && !isDisabled) {
        el.click();
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: 'No se encontró el botón Siguiente o está deshabilitado' });
      }
      return false;
    }

    return false;
  });
}
