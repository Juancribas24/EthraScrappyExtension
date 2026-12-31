export type ExtractMode = 'paragraphs' | 'text' | 'html';

export interface SiteProfile {
  id: string;
  name: string;
  urlPattern: string;
  titleSelector: string;
  contentSelector: string;
  excludeSelectors: string[];
  nextSelector: string;
  extractMode: ExtractMode;
  delayMs: number;
  createdAt: number;
}

export type ChapterPrefix = 'capitulo_' | '';
export type NumberingMode = 'auto' | 'sequence';

export interface AppSettings {
  skipBrowserHistory: boolean;
  flatDownloadName: boolean;
  autoZipOnFinish: boolean;
  saveImages: boolean;
  skipDuplicateImages: boolean;
}

export interface R2Config {
  accountId: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl: string;
  convertToWebp: boolean;
  webpQuality: number;
}

export interface ScrapeProject {
  id: string;
  name: string;
  profileId: string;
  urlMatch?: string;
  folderSubpath?: string;
  nextChapter?: number;
  chapterPrefix?: ChapterPrefix;
  numberingMode?: NumberingMode;
  lastFingerprint?: string;
  lastWrittenNum?: number;
  lastScrapedTitleNum?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ExtractedImage {
  id: string;
  url: string;
  alt: string;
  filenameHint?: string;
  isCover?: boolean;
  width?: number;
  height?: number;
}

export interface ScrapedItem {
  id: string;
  projectId: string;
  profileId: string;
  url: string;
  title: string;
  text: string;
  html?: string;
  images?: ExtractedImage[];
  nextUrl: string | null;
  scrapedAt: number;
  order: number;
}

export interface AutomationState {
  running: boolean;
  tabId: number | null;
  projectId: string | null;
  profileId: string | null;
  pagesScraped: number;
  maxPages: number;
  lastUrl: string;
  lastTitle: string;
  lastError: string | null;
  lastWarning?: string | null;
  startedAt: number | null;
}

export interface PickedSelectorInfo {
  selector: string;
  tagName: string;
  sampleText: string;
  url: string;
  pickedAt: number;
}

export interface ExtractResult {
  ok: boolean;
  url: string;
  title: string;
  text: string;
  html?: string;
  images?: ExtractedImage[];
  nextUrl: string | null;
  hasNextElement: boolean;
  error?: string;
}

export type RuntimeMessage =
  | { type: 'PING' }
  | { type: 'EXTRACT_PAGE'; profile: SiteProfile; includeHtml?: boolean }
  | { type: 'CLICK_NEXT'; selector: string }
  | { type: 'START_PICKER'; targetField?: 'titleSelector' | 'contentSelector' | 'nextSelector' }
  | { type: 'PICKER_RESULT'; info: PickedSelectorInfo; targetField?: string }
  | { type: 'SCRAPE_TAB'; tabId: number; projectId: string; profileId: string; includeHtml?: boolean }
  | {
      type: 'SCRAPE_SELECTED_TABS';
      tabIds: number[];
      projectId: string;
      profileId: string;
      includeHtml?: boolean;
    }
  | {
      type: 'START_AUTOMATION';
      tabId: number;
      projectId: string;
      profileId: string;
      maxPages: number;
    }
  | { type: 'STOP_AUTOMATION' }
  | { type: 'GET_AUTOMATION_STATE' }
  | { type: 'WRITE_TO_FOLDER'; projectId: string; title: string; text: string; images?: ExtractedImage[] };
