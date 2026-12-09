import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import type {
  BrowserLaunchConfig,
  BrowserLaunchMode,
  BrowserState,
  LogEntry,
} from '../types.js';

export interface BrowserSessionOptions {
  profileDir?: string;
  headless?: boolean;
  allowLocalhost?: boolean;
  onLog?: (level: LogEntry['level'], message: string) => void;
  onStateChange?: (state: BrowserState) => void;
}

const ALLOWED_HOST_SUFFIXES = ['netacad.com', 'skillsforall.com', 'cisco.com'];
const PROFILE_DIRECTORY_PATTERN = /^[A-Za-z0-9 _.-]+$/;

/**
 * Manages a persistent Playwright Google Chrome session (or CDP attachment) so the
 * user can authenticate manually once and reuse their NetAcad session across runs.
 */
export class BrowserSession {
  private readonly profileDir: string;
  private readonly headless: boolean;
  private readonly allowLocalhost: boolean;
  private readonly onLog?: (level: LogEntry['level'], message: string) => void;
  private readonly onStateChange?: (state: BrowserState) => void;

  private cdpBrowser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private state: BrowserState = 'closed';
  private browserChannel: string | null = null;
  private launchMode: BrowserLaunchMode = 'chrome_dedicated';
  private activeProfilePath: string | null = null;

  constructor(options: BrowserSessionOptions = {}) {
    this.profileDir = options.profileDir ?? path.resolve(process.cwd(), '.chrome-profile');
    this.headless = options.headless ?? false;
    this.allowLocalhost = options.allowLocalhost ?? false;
    this.onLog = options.onLog;
    this.onStateChange = options.onStateChange;
  }

  private setState(next: BrowserState): void {
    this.state = next;
    this.onStateChange?.(next);
  }

  private log(level: LogEntry['level'], message: string): void {
    this.onLog?.(level, message);
  }

  getState(): BrowserState {
    return this.state;
  }

  getBrowserChannel(): string | null {
    return this.browserChannel;
  }

  getLaunchMode(): BrowserLaunchMode {
    return this.launchMode;
  }

  getActiveProfilePath(): string | null {
    return this.activeProfilePath;
  }

  getDefaultProfileDir(): string {
    return this.profileDir;
  }

  isOpen(): boolean {
    return (
      this.state === 'open' &&
      this.context !== null &&
      this.page !== null &&
      !this.page.isClosed()
    );
  }

  getPage(): Page {
    if (!this.isOpen() || !this.page) {
      throw new Error('Browser session is not open. Launch Chrome first.');
    }
    return this.page;
  }

  /** Validate CDP endpoint URLs (strictly localhost / 127.0.0.1 over http). */
  isAllowedCdpUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost') return false;
      const port = Number(parsed.port);
      return Number.isInteger(port) && port >= 1 && port <= 65535;
    } catch {
      return false;
    }
  }

  /** Validate target URLs before navigating from the dashboard or API. */
  isAllowedNavigationUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      const hostname = parsed.hostname.toLowerCase();

      if (this.allowLocalhost && (hostname === '127.0.0.1' || hostname === 'localhost')) {
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      }

      if (parsed.protocol !== 'https:') {
        return false;
      }

      return ALLOWED_HOST_SUFFIXES.some(
        (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
      );
    } catch {
      return false;
    }
  }

  private attachPageListeners(context: BrowserContext, page: Page): void {
    page.on('close', () => {
      if (this.context && this.context.pages().length === 0) {
        this.page = null;
        if (!this.cdpBrowser) {
          this.setState('closed');
        }
      } else if (this.context) {
        const remaining = this.context.pages().find((p) => !p.isClosed()) ?? null;
        this.page = remaining;
        if (!remaining && !this.cdpBrowser) {
          this.setState('closed');
        }
      }
    });

    void context;
  }

  private async ensureEsbuildShimOnPage(page: Page): Promise<void> {
    for (const frame of page.frames()) {
      try {
        await frame.evaluate('window.__name = window.__name || function(t) { return t; };');
      } catch {
        // Ignore inaccessible or detached frames.
      }
    }
  }

  /** Launch Google Chrome (dedicated/custom profile) or attach to running Chrome via CDP. */
  async launch(
    startUrl = 'https://www.netacad.com',
    launchConfig?: Partial<BrowserLaunchConfig>,
  ): Promise<Page> {
    if (this.isOpen() && this.page) {
      if (startUrl && this.isAllowedNavigationUrl(startUrl) && this.page.url() === 'about:blank') {
        await this.navigate(startUrl);
      }
      return this.page;
    }

    if (this.state === 'launching') {
      throw new Error('Browser launch is already in progress.');
    }

    const mode: BrowserLaunchMode = launchConfig?.mode ?? 'chrome_dedicated';
    this.setState('launching');

    if (mode === 'chrome_cdp') {
      const cdpUrl = launchConfig?.cdpUrl?.trim() || 'http://127.0.0.1:9222';
      if (!this.isAllowedCdpUrl(cdpUrl)) {
        this.setState('error');
        throw new Error(
          `Invalid CDP URL "${cdpUrl}". Only http://127.0.0.1:<port> or http://localhost:<port> is allowed.`,
        );
      }

      try {
        const browser = await chromium.connectOverCDP(cdpUrl);
        const context = browser.contexts()[0];
        if (!context) {
          await browser.close().catch(() => {});
          throw new Error('Connected to Chrome CDP, but no browser context was found.');
        }

        await context.addInitScript('window.__name = window.__name || function(t) { return t; };');

        const pages = context.pages().filter((p) => !p.isClosed());
        const existingNetAcad = pages.find((p) => {
          const u = p.url().toLowerCase();
          return u.includes('netacad.com') || u.includes('skillsforall.com');
        });
        const page = existingNetAcad ?? pages[0] ?? (await context.newPage());

        await this.ensureEsbuildShimOnPage(page);

        this.cdpBrowser = browser;
        this.context = context;
        this.page = page;
        this.browserChannel = 'Google Chrome (CDP)';
        this.launchMode = 'chrome_cdp';
        this.activeProfilePath = cdpUrl;

        browser.on('disconnected', () => {
          this.cdpBrowser = null;
          this.context = null;
          this.page = null;
          this.browserChannel = null;
          this.activeProfilePath = null;
          this.setState('closed');
          this.log('info', 'Disconnected from Chrome CDP session.');
        });

        this.attachPageListeners(context, page);
        this.setState('open');
        this.log('info', `Attached to running Google Chrome via CDP (${cdpUrl}).`);

        const currentUrl = page.url().toLowerCase();
        const alreadyOnNetAcad =
          currentUrl.includes('netacad.com') || currentUrl.includes('skillsforall.com');
        if (startUrl && (currentUrl === 'about:blank' || !alreadyOnNetAcad)) {
          await this.navigate(startUrl);
        }

        return page;
      } catch (error) {
        this.setState('error');
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Unable to connect to Chrome via CDP (${cdpUrl}). Start Chrome with --remote-debugging-port=9222 and a custom --user-data-dir first. Details: ${detail}`,
        );
      }
    }

    // chrome_dedicated or chrome_custom_dir
    let targetDir = this.profileDir;
    if (mode === 'chrome_custom_dir') {
      const customDir = launchConfig?.userDataDir?.trim();
      if (!customDir) {
        this.setState('error');
        throw new Error('Custom Chrome profile directory path is required.');
      }
      targetDir = customDir;
    }

    const resolvedTarget = path.resolve(targetDir);
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) {
      const defaultChromeUserData = path.resolve(localAppData, 'Google', 'Chrome', 'User Data');
      if (resolvedTarget.toLowerCase() === defaultChromeUserData.toLowerCase()) {
        this.log(
          'warn',
          'Chrome 136+ blocks remote debugging on the default Chrome "User Data" folder. Dedicated Chrome Profile or CDP with a custom --user-data-dir is recommended.',
        );
      }
    }

    await fs.mkdir(resolvedTarget, { recursive: true });

    const launchArgs: string[] = this.headless ? [] : ['--start-maximized'];
    if (mode === 'chrome_custom_dir' && launchConfig?.profileDirectory?.trim()) {
      const profileDirName = launchConfig.profileDirectory.trim();
      if (!PROFILE_DIRECTORY_PATTERN.test(profileDirName)) {
        this.setState('error');
        throw new Error('Invalid Chrome profile directory name.');
      }
      launchArgs.push(`--profile-directory=${profileDirName}`);
    }

    const attempts: Array<{ label: string; channel?: 'chrome' | 'msedge' }> = [
      { label: 'Google Chrome', channel: 'chrome' },
      { label: 'Microsoft Edge', channel: 'msedge' },
      { label: 'bundled Chromium' },
    ];

    let lastError: unknown = null;

    for (const attempt of attempts) {
      try {
        const context = await chromium.launchPersistentContext(resolvedTarget, {
          headless: this.headless,
          channel: attempt.channel,
          viewport: this.headless ? { width: 1280, height: 800 } : null,
          args: launchArgs,
        });

        this.cdpBrowser = null;
        this.context = context;
        await context.addInitScript('window.__name = window.__name || function(t) { return t; };');
        this.browserChannel = attempt.label;
        this.launchMode = mode;
        this.activeProfilePath = resolvedTarget;

        const existingPages = context.pages();
        const page = existingPages.length > 0 ? existingPages[0] : await context.newPage();
        this.page = page;

        context.on('close', () => {
          this.cdpBrowser = null;
          this.context = null;
          this.page = null;
          this.browserChannel = null;
          this.activeProfilePath = null;
          this.setState('closed');
          this.log('info', 'Browser context closed.');
        });

        this.attachPageListeners(context, page);
        this.setState('open');
        this.log('info', `Launched ${attempt.label} (${mode}) with profile: ${resolvedTarget}`);

        if (startUrl) {
          await this.navigate(startUrl);
        }

        return page;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);

        const isDefaultUserDataBlock =
          message.includes('DevTools remote debugging requires a non-default data directory') ||
          message.includes('user data directory is already in use') ||
          message.includes('Target page, context or browser has been closed');

        if (isDefaultUserDataBlock) {
          this.setState('error');
          throw new Error(
            'Chrome rejected this profile folder (Chrome 136+ blocks remote debugging on the default "User Data" folder, or that Chrome profile is already open). Use "Google Chrome — Dedicated Persistent Profile" or "Attach via CDP" with a custom --user-data-dir.',
          );
        }

        const isMissingBinary =
          message.includes("Executable doesn't exist") ||
          message.includes('Failed to launch') ||
          message.includes('not found');

        if (!isMissingBinary) {
          break;
        }
        this.log('warn', `${attempt.label} unavailable, trying next browser fallback...`);
      }
    }

    this.setState('error');
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Unable to launch Playwright browser: ${detail}`);
  }

  /** Navigate the active page to an allowed URL. */
  async navigate(url: string): Promise<void> {
    if (!this.isAllowedNavigationUrl(url)) {
      throw new Error(`Navigation blocked for disallowed URL: ${url}`);
    }
    const page = this.getPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(800);
  }

  /** Capture a PNG screenshot buffer of the active page. */
  async screenshotPng(): Promise<Buffer> {
    const page = this.getPage();
    return page.screenshot({ type: 'png', fullPage: false });
  }

  /** Cleanly close the persistent browser context or disconnect from CDP. */
  async close(): Promise<void> {
    const cdp = this.cdpBrowser;
    const ctx = this.context;
    this.cdpBrowser = null;
    this.context = null;
    this.page = null;
    this.browserChannel = null;
    this.activeProfilePath = null;

    if (cdp) {
      try {
        await cdp.close();
      } catch {
        // Ignore already-disconnected CDP errors during shutdown.
      }
    } else if (ctx) {
      try {
        await ctx.close();
      } catch {
        // Ignore already-closed context errors during shutdown.
      }
    }
    this.setState('closed');
  }
}
