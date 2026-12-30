import {
  AppSettings,
  AutomationState,
  PickedSelectorInfo,
  ScrapeProject,
  ScrapedItem,
  SiteProfile,
} from './types';

const KEYS = {
  PROFILES: 'ethra_profiles',
  PROJECTS: 'ethra_projects',
  ITEMS: 'ethra_items',
  AUTOMATION: 'ethra_automation',
  LAST_PICKED: 'ethra_last_picked',
  ACTIVE_PROJECT: 'ethra_active_project',
  SETTINGS: 'ethra_settings',
} as const;

export const DEFAULT_APP_SETTINGS: AppSettings = {
  skipBrowserHistory: true,
  flatDownloadName: true,
  autoZipOnFinish: false,
  saveImages: true,
  skipDuplicateImages: true,
};

export const DEFAULT_PROFILE: SiteProfile = {
  id: 'default-auto',
  name: 'Genérico (Auto)',
  urlPattern: '*',
  titleSelector: 'h1, .chapter-title, .entry-title, title',
  contentSelector: 'article, main, .chapter-content, .entry-content, #content, body',
  excludeSelectors: [
    'script',
    'style',
    'noscript',
    'nav',
    'header',
    'footer',
    'aside',
    '.ads',
    '.advertisement',
    '[aria-hidden="true"]',
  ],
  nextSelector: 'a[rel="next"], .next-chap, .nav-next a, a.next',
  extractMode: 'paragraphs',
  delayMs: 1500,
  createdAt: 0,
};

export const KAKAO_PROFILE: SiteProfile = {
  id: 'builtin-kakaopage',
  name: 'KakaoPage (Novelas)',
  urlPattern: 'page.kakao.com',
  titleSelector: '.DC2CN h1, .DC2CN .txt0, h1',
  contentSelector: '.DC2CN',
  excludeSelectors: ['script', 'style'],
  nextSelector: 'button[aria-disabled="false"]:has(img[alt="다음 페이지"])',
  extractMode: 'paragraphs',
  delayMs: 1200,
  createdAt: 0,
};

export const BOOKKOR_PROFILE: SiteProfile = {
  id: 'builtin-bookkor',
  name: 'Bookkor (Novelas)',
  urlPattern: 'bookkor.com',
  titleSelector: 'h1.truncate.text-lg.font-bold.text-foreground, h1, .chapter-title, .entry-title, title',
  contentSelector: 'article.novel-reader',
  excludeSelectors: ['script', 'style', 'noscript'],
  nextSelector: '',
  extractMode: 'paragraphs',
  delayMs: 1500,
  createdAt: 0,
};

export const BUILTIN_PROFILES: SiteProfile[] = [DEFAULT_PROFILE, KAKAO_PROFILE, BOOKKOR_PROFILE];

export const DEFAULT_PROJECT: ScrapeProject = {
  id: 'default-project',
  name: 'Carpeta General',
  profileId: DEFAULT_PROFILE.id,
  createdAt: 0,
  updatedAt: 0,
};

export const INITIAL_AUTOMATION_STATE: AutomationState = {
  running: false,
  tabId: null,
  projectId: null,
  profileId: null,
  pagesScraped: 0,
  maxPages: 10,
  lastUrl: '',
  lastTitle: '',
  lastError: null,
  startedAt: null,
};

export function uid(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export async function getProfiles(): Promise<SiteProfile[]> {
  const res = await chrome.storage.local.get(KEYS.PROFILES);
  const list = (res[KEYS.PROFILES] as SiteProfile[] | undefined) ?? [];
  if (list.length === 0) {
    await chrome.storage.local.set({ [KEYS.PROFILES]: BUILTIN_PROFILES });
    return BUILTIN_PROFILES;
  }
  const missing = BUILTIN_PROFILES.filter((bp) => !list.some((p) => p.id === bp.id));
  if (missing.length > 0) {
    const merged = [...list, ...missing];
    await chrome.storage.local.set({ [KEYS.PROFILES]: merged });
    return merged;
  }
  return list;
}

export async function saveProfile(profile: SiteProfile): Promise<SiteProfile[]> {
  const list = await getProfiles();
  const idx = list.findIndex((p) => p.id === profile.id);
  const next = idx >= 0 ? list.map((p, i) => (i === idx ? profile : p)) : [...list, profile];
  await chrome.storage.local.set({ [KEYS.PROFILES]: next });
  return next;
}

export async function deleteProfile(id: string): Promise<SiteProfile[]> {
  const list = await getProfiles();
  const next = list.filter((p) => p.id !== id);
  const final = next.length > 0 ? next : [DEFAULT_PROFILE];
  await chrome.storage.local.set({ [KEYS.PROFILES]: final });
  return final;
}

export async function matchProfileForUrl(url: string): Promise<SiteProfile> {
  const profiles = await getProfiles();
  const specific = profiles.find((p) => {
    if (!p.urlPattern || p.urlPattern === '*') return false;
    return url.toLowerCase().includes(p.urlPattern.toLowerCase());
  });
  return specific ?? profiles[0] ?? DEFAULT_PROFILE;
}

export async function getProjects(): Promise<ScrapeProject[]> {
  const res = await chrome.storage.local.get(KEYS.PROJECTS);
  const list = (res[KEYS.PROJECTS] as ScrapeProject[] | undefined) ?? [];
  if (list.length === 0) {
    const initial = { ...DEFAULT_PROJECT, createdAt: Date.now(), updatedAt: Date.now() };
    await chrome.storage.local.set({ [KEYS.PROJECTS]: [initial] });
    return [initial];
  }
  return list;
}

export async function saveProject(project: ScrapeProject): Promise<ScrapeProject[]> {
  const list = await getProjects();
  const idx = list.findIndex((p) => p.id === project.id);
  const next = idx >= 0 ? list.map((p, i) => (i === idx ? project : p)) : [...list, project];
  await chrome.storage.local.set({ [KEYS.PROJECTS]: next });
  return next;
}

export async function deleteProject(id: string): Promise<ScrapeProject[]> {
  const list = await getProjects();
  const next = list.filter((p) => p.id !== id);
  const final =
    next.length > 0
      ? next
      : [{ ...DEFAULT_PROJECT, createdAt: Date.now(), updatedAt: Date.now() }];
  await chrome.storage.local.set({ [KEYS.PROJECTS]: final });
  // Also remove items belonging to the deleted project
  const items = await getItems();
  await chrome.storage.local.set({
    [KEYS.ITEMS]: items.filter((item) => item.projectId !== id),
  });
  await clearProjectSeenImages(id);
  return final;
}

function safeDecodeUri(input: string): string {
  try {
    return decodeURIComponent(input);
  } catch {
    return input;
  }
}

function normalizeBookkorHost(input: string): string {
  return input.replace(/(^|\/\/)(?:[a-z0-9-]+\.)+bookkor\.com(?=\/|$|\?|#)/i, '$1bookkor.com');
}

export function suggestUrlMatch(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    const host = u.hostname.toLowerCase();
    const isBookkor = host === 'bookkor.com' || host.endsWith('.bookkor.com');
    const chosen = isBookkor ? segments.slice(0, 1) : segments.slice(0, 2);
    const baseHost = isBookkor ? 'bookkor.com' : u.hostname;
    const decoded = chosen.map(safeDecodeUri);
    return decoded.length > 0 ? `${baseHost}/${decoded.join('/')}` : baseHost;
  } catch {
    return '';
  }
}

export async function matchProjectForUrl(url: string): Promise<ScrapeProject | null> {
  const projects = await getProjects();
  const lower = normalizeBookkorHost(safeDecodeUri(url)).toLowerCase();
  const matches = projects.filter((p) => {
    const rawPattern = p.urlMatch?.trim();
    if (!rawPattern) return false;
    const pattern = normalizeBookkorHost(safeDecodeUri(rawPattern)).toLowerCase();
    const idx = lower.indexOf(pattern);
    if (idx === -1) return false;
    const nextChar = lower[idx + pattern.length];
    return !nextChar || nextChar === '/' || nextChar === '?' || nextChar === '#' || pattern.endsWith('/');
  });
  if (matches.length === 0) return null;
  matches.sort((a, b) => (b.urlMatch?.length ?? 0) - (a.urlMatch?.length ?? 0));
  return matches[0];
}

export async function getActiveProjectId(): Promise<string> {
  const res = await chrome.storage.local.get(KEYS.ACTIVE_PROJECT);
  const projects = await getProjects();
  const stored = res[KEYS.ACTIVE_PROJECT] as string | undefined;
  if (stored && projects.some((p) => p.id === stored)) {
    return stored;
  }
  const fallback = projects[0].id;
  await chrome.storage.local.set({ [KEYS.ACTIVE_PROJECT]: fallback });
  return fallback;
}

export async function setActiveProjectId(id: string): Promise<void> {
  await chrome.storage.local.set({ [KEYS.ACTIVE_PROJECT]: id });
}

export async function getItems(projectId?: string): Promise<ScrapedItem[]> {
  const res = await chrome.storage.local.get(KEYS.ITEMS);
  const list = (res[KEYS.ITEMS] as ScrapedItem[] | undefined) ?? [];
  const filtered = projectId ? list.filter((i) => i.projectId === projectId) : list;
  return filtered.sort((a, b) => a.order - b.order);
}

export async function addItem(
  item: Omit<ScrapedItem, 'id' | 'scrapedAt' | 'order'>,
): Promise<ScrapedItem> {
  const all = await getItems();
  const projectItems = all.filter((i) => i.projectId === item.projectId);
  const maxOrder = projectItems.reduce((max, i) => Math.max(max, i.order), 0);

  const created: ScrapedItem = {
    ...item,
    id: uid('item'),
    scrapedAt: Date.now(),
    order: maxOrder + 1,
  };
  await chrome.storage.local.set({ [KEYS.ITEMS]: [...all, created] });

  const projects = await getProjects();
  const proj = projects.find((p) => p.id === item.projectId);
  if (proj) {
    await saveProject({ ...proj, updatedAt: Date.now() });
  }
  return created;
}

export async function deleteItem(id: string): Promise<ScrapedItem[]> {
  const all = await getItems();
  const next = all.filter((i) => i.id !== id);
  await chrome.storage.local.set({ [KEYS.ITEMS]: next });
  return next;
}

export async function clearProjectItems(projectId: string): Promise<void> {
  const all = await getItems();
  await chrome.storage.local.set({
    [KEYS.ITEMS]: all.filter((i) => i.projectId !== projectId),
  });
  await clearProjectSeenImages(projectId);
}

export async function clearAllItems(): Promise<void> {
  await chrome.storage.local.set({ [KEYS.ITEMS]: [], ethra_seen_images: {} });
}

async function clearProjectSeenImages(projectId: string): Promise<void> {
  const res = await chrome.storage.local.get('ethra_seen_images');
  const map = (res.ethra_seen_images as Record<string, unknown> | undefined) ?? {};
  if (projectId in map) {
    delete map[projectId];
    await chrome.storage.local.set({ ethra_seen_images: map });
  }
}

export async function getAppSettings(): Promise<AppSettings> {
  const res = await chrome.storage.local.get(KEYS.SETTINGS);
  return {
    ...DEFAULT_APP_SETTINGS,
    ...((res[KEYS.SETTINGS] as Partial<AppSettings> | undefined) ?? {}),
  };
}

export async function saveAppSettings(next: AppSettings): Promise<void> {
  await chrome.storage.local.set({ [KEYS.SETTINGS]: next });
}

export async function getAutomationState(): Promise<AutomationState> {
  const res = await chrome.storage.local.get(KEYS.AUTOMATION);
  return (res[KEYS.AUTOMATION] as AutomationState | undefined) ?? { ...INITIAL_AUTOMATION_STATE };
}

export async function setAutomationState(state: AutomationState): Promise<void> {
  await chrome.storage.local.set({ [KEYS.AUTOMATION]: state });
}

export async function setLastPickedSelector(info: PickedSelectorInfo | null): Promise<void> {
  await chrome.storage.local.set({ [KEYS.LAST_PICKED]: info });
}

export async function getLastPickedSelector(): Promise<PickedSelectorInfo | null> {
  const res = await chrome.storage.local.get(KEYS.LAST_PICKED);
  return (res[KEYS.LAST_PICKED] as PickedSelectorInfo | undefined) ?? null;
}
