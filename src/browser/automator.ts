import { EventEmitter } from 'node:events';
import type { Page } from 'playwright';
import { ProgressStore } from '../storage/progressStore.js';
import { StudyStore } from '../storage/studyStore.js';
import {
  DEFAULT_AUTOMATION_CONFIG,
  type AuthState,
  type AutomationConfig,
  type BrowserLaunchMode,
  type BrowserState,
  type CourseOutline,
  type GuardAlert,
  type LessonStudyNote,
  type LogEntry,
  type OutlineItem,
  type PageInspection,
  type ProgressSnapshot,
  type RunnerStatus,
  type StudySummary,
  type SweepResult,
} from '../types.js';
import {
  checkAuthState,
  detectGuard,
  extractStudyNotes,
  getCourseOutline,
  inspectCurrentPage,
  navigateToOutlineItem,
} from './netacadScraper.js';
import { BrowserSession } from './session.js';

export interface AutomatorStatusPayload {
  browserState: BrowserState;
  browserChannel: string | null;
  browserMode: BrowserLaunchMode;
  profilePath: string | null;
  authState: AuthState;
  runnerStatus: RunnerStatus;
  guard: GuardAlert;
  currentUrl: string | null;
  config: AutomationConfig;
  lastOutline: CourseOutline | null;
  lastInspection: PageInspection | null;
  lastSweep: SweepResult | null;
  studySummary: StudySummary;
  pagesProcessedThisRun: number;
}

/**
 * Automates non-graded NetAcad lesson reading interactions across iframes and
 * open Shadow DOMs while strictly pausing on authentication, CAPTCHAs, and quizzes.
 */
export class NetAcadAutomator extends EventEmitter {
  private readonly session: BrowserSession;
  private readonly store: ProgressStore;
  private readonly studyStore: StudyStore;

  private config: AutomationConfig = { ...DEFAULT_AUTOMATION_CONFIG };
  private runnerStatus: RunnerStatus = 'idle';
  private authState: AuthState = 'unknown';
  private lastGuard: GuardAlert = { kind: 'none', reason: '' };
  private lastOutline: CourseOutline | null = null;
  private lastInspection: PageInspection | null = null;
  private lastSweep: SweepResult | null = null;
  private pagesProcessedThisRun = 0;

  private logs: LogEntry[] = [];
  private nextLogId = 1;
  private pauseRequested = false;
  private stopRequested = false;
  private resumeResolver: ((action: 'resume' | 'advance_resume' | 'stop') => void) | null = null;

  constructor(
    session: BrowserSession,
    store: ProgressStore,
    studyStore: StudyStore = new StudyStore(),
  ) {
    super();
    this.session = session;
    this.store = store;
    this.studyStore = studyStore;
  }

  log(level: LogEntry['level'], message: string, details?: Record<string, unknown>): LogEntry {
    const entry: LogEntry = {
      id: this.nextLogId++,
      timestamp: new Date().toISOString(),
      level,
      message,
      details,
    };
    this.logs.push(entry);
    if (this.logs.length > 300) {
      this.logs = this.logs.slice(-300);
    }
    this.emit('log', entry);
    return entry;
  }

  getLogs(): LogEntry[] {
    return [...this.logs];
  }

  clearLogs(): void {
    this.logs = [];
  }

  getConfig(): AutomationConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<AutomationConfig>): AutomationConfig {
    const next: AutomationConfig = {
      ...this.config,
      ...patch,
    };
    next.stepDelayMs = Math.max(100, Math.min(5000, Number(next.stepDelayMs) || 350));
    next.maxPagesPerRun = Math.max(1, Math.min(200, Number(next.maxPagesPerRun) || 25));
    next.onAssessment = next.onAssessment === 'skip' ? 'skip' : 'pause';
    this.config = next;
    this.emitState();
    return this.getConfig();
  }

  getLastOutline(): CourseOutline | null {
    return this.lastOutline;
  }

  setLastOutline(outline: CourseOutline | null): void {
    this.lastOutline = outline;
    this.emitState();
  }

  async refreshStatus(): Promise<AutomatorStatusPayload> {
    if (this.session.isOpen()) {
      const page = this.session.getPage();
      try {
        this.lastGuard = await detectGuard(page);
        this.authState = await checkAuthState(page);
      } catch {
        // Ignore transient navigation errors.
      }
    } else {
      this.authState = 'unknown';
      this.lastGuard = { kind: 'none', reason: '' };
    }
    return this.getStatus();
  }

  getStatus(): AutomatorStatusPayload {
    let currentUrl: string | null = null;
    if (this.session.isOpen()) {
      try {
        currentUrl = this.session.getPage().url();
      } catch {
        currentUrl = null;
      }
    }

    return {
      browserState: this.session.getState(),
      browserChannel: this.session.getBrowserChannel(),
      browserMode: this.session.getLaunchMode(),
      profilePath: this.session.getActiveProfilePath(),
      authState: this.authState,
      runnerStatus: this.runnerStatus,
      guard: this.lastGuard,
      currentUrl,
      config: this.getConfig(),
      lastOutline: this.lastOutline,
      lastInspection: this.lastInspection,
      lastSweep: this.lastSweep,
      studySummary: this.studyStore.getSummary(),
      pagesProcessedThisRun: this.pagesProcessedThisRun,
    };
  }

  getStudySummary(): StudySummary {
    return this.studyStore.getSummary();
  }

  getStudyNotes(): LessonStudyNote[] {
    return this.studyStore.getNotes();
  }

  async captureCurrentStudyNotes(): Promise<LessonStudyNote | null> {
    const page = this.session.getPage();
    const guard = await detectGuard(page);
    if (guard.kind !== 'none') {
      this.log('warn', `Skipped study note capture: ${guard.reason}`);
      return null;
    }

    const note = await extractStudyNotes(page);
    await this.studyStore.upsertNote(note);
    this.log(
      'info',
      `Captured study notes for "${note.title}" (${note.flashcards.length} flashcards, ${note.tables.length} tables).`,
    );
    this.emit('study', note);
    this.emitState();
    return note;
  }

  emitState(): void {
    this.emit('state', this.getStatus());
  }

  async inspectPage(): Promise<PageInspection> {
    const page = this.session.getPage();
    const inspection = await inspectCurrentPage(page);
    this.lastInspection = inspection;
    this.lastGuard = inspection.guard;
    this.authState = await checkAuthState(page);
    this.emitState();
    return inspection;
  }

  async scanOutline(expandModules = true): Promise<CourseOutline> {
    const page = this.session.getPage();
    const outline = await getCourseOutline(page, expandModules);
    this.lastOutline = outline;
    await this.recordSnapshot(outline);
    this.emitState();
    return outline;
  }

  private async recordSnapshot(outline: CourseOutline): Promise<ProgressSnapshot> {
    const snapshot: ProgressSnapshot = {
      id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      capturedAt: new Date().toISOString(),
      courseTitle: outline.courseTitle,
      url: outline.url,
      completedTopics: outline.completedTopics,
      totalTopics: outline.totalTopics,
      computedPercent: outline.computedPercent,
      reportedPercent: outline.reportedPercent,
    };
    await this.store.addSnapshot(snapshot);
    this.emit('progress', snapshot);
    return snapshot;
  }

  /**
   * Sweep all enabled non-graded interactive blocks on the current NetAcad page.
   * Immediately refuses if a login wall, CAPTCHA, or assessment is detected.
   */
  async sweepCurrentPage(configOverride?: Partial<AutomationConfig>): Promise<SweepResult> {
    const cfg: AutomationConfig = configOverride
      ? { ...this.config, ...configOverride }
      : this.getConfig();

    const page = this.session.getPage();
    const title = await page.title();
    const url = page.url();
    const guard = await detectGuard(page);
    this.lastGuard = guard;

    if (guard.kind === 'auth' || guard.kind === 'captcha') {
      this.log('pause', `Sweep halted: ${guard.reason}`);
      const blocked: SweepResult = {
        url,
        title,
        guard,
        accordionsOpened: 0,
        tabsClicked: 0,
        flipcardsFlipped: 0,
        carouselSteps: 0,
        hotgraphicsOpened: 0,
        transcriptsOpened: 0,
        scrollSteps: 0,
        passesRun: 0,
        skippedReason: guard.reason,
        errors: [],
      };
      this.lastSweep = blocked;
      this.emitState();
      return blocked;
    }

    if (guard.kind === 'assessment') {
      this.log('pause', `Assessment detected — refusing to auto-answer: ${guard.reason}`);
      const blocked: SweepResult = {
        url,
        title,
        guard,
        accordionsOpened: 0,
        tabsClicked: 0,
        flipcardsFlipped: 0,
        carouselSteps: 0,
        hotgraphicsOpened: 0,
        transcriptsOpened: 0,
        scrollSteps: 0,
        passesRun: 0,
        skippedReason: guard.reason,
        errors: [],
      };
      this.lastSweep = blocked;
      this.emitState();
      return blocked;
    }

    const result: SweepResult = {
      url,
      title,
      guard,
      accordionsOpened: 0,
      tabsClicked: 0,
      flipcardsFlipped: 0,
      carouselSteps: 0,
      hotgraphicsOpened: 0,
      transcriptsOpened: 0,
      scrollSteps: 0,
      passesRun: 0,
      errors: [],
    };

    for (const frame of page.frames()) {
      if (this.stopRequested) break;
      try {
        const frameStats = await frame.evaluate(async (options) => {
          const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

          const collectAll = (root: Document | ShadowRoot): Element[] => {
            const out: Element[] = [];
            const stack: Array<Document | ShadowRoot | Element> = [root];
            while (stack.length > 0) {
              const node = stack.pop();
              if (!node) continue;
              const children = node.children;
              for (let i = 0; i < children.length; i++) {
                const el = children[i];
                out.push(el);
                if (el.shadowRoot) stack.push(el.shadowRoot);
                stack.push(el);
              }
            }
            return out;
          };

          const closestShadow = (start: Element, selector: string): Element | null => {
            let cur: Element | null = start;
            while (cur) {
              if (cur.matches(selector)) return cur;
              if (cur.parentElement) {
                cur = cur.parentElement;
              } else {
                const root = cur.getRootNode();
                cur = root instanceof ShadowRoot ? root.host : null;
              }
            }
            return null;
          };

          const inQuizContainer = (el: Element): boolean =>
            closestShadow(
              el,
              '.mcq-component, .gmcq-component, .matching-component, .slider-component, .textinput-component, .assessment, mcq-view, gmcq-view, matching-view',
            ) !== null;

          const clickSafely = async (el: Element, delayMs: number) => {
            try {
              (el as HTMLElement).scrollIntoView({ behavior: 'instant', block: 'center' });
            } catch {
              // Ignore scrollIntoView errors on detached elements.
            }
            (el as HTMLElement).click();
            await sleep(delayMs);
          };

          const stats = {
            accordionsOpened: 0,
            tabsClicked: 0,
            flipcardsFlipped: 0,
            carouselSteps: 0,
            hotgraphicsOpened: 0,
            transcriptsOpened: 0,
            scrollSteps: 0,
            passesRun: 0,
          };

          for (let pass = 0; pass < 2; pass++) {
            let interactionsThisPass = 0;
            stats.passesRun++;

            // 1. Accordions
            if (options.accordions) {
              const accButtons = collectAll(document).filter((el) => {
                if (inQuizContainer(el)) return false;
                const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                const tag = el.tagName.toLowerCase();
                const isAcc =
                  cls.includes('accordion__item-btn') ||
                  (tag === 'button' &&
                    el.hasAttribute('aria-expanded') &&
                    closestShadow(el, '[class*="accordion"], accordion-view') !== null) ||
                  (tag === 'summary' && el.parentElement?.tagName.toLowerCase() === 'details');
                if (!isAcc) return false;
                if (tag === 'summary') return !el.parentElement?.hasAttribute('open');
                return el.getAttribute('aria-expanded') === 'false';
              });

              for (const btn of accButtons) {
                await clickSafely(btn, options.stepDelayMs);
                stats.accordionsOpened++;
                interactionsThisPass++;
              }
            }

            // 2. Tabs
            if (options.tabs) {
              const tabButtons = collectAll(document).filter((el) => {
                if (inQuizContainer(el)) return false;
                const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                const role = (el.getAttribute('role') || '').toLowerCase();
                const isTab =
                  role === 'tab' ||
                  cls.includes('tabs-nav__item-btn') ||
                  (el.tagName.toLowerCase() === 'button' &&
                    closestShadow(el, '[class*="tabs"], tabs-view') !== null);
                if (!isTab) return false;
                return (
                  el.getAttribute('aria-selected') !== 'true' &&
                  !cls.includes('is-selected') &&
                  !cls.includes('active')
                );
              });

              for (const tab of tabButtons) {
                await clickSafely(tab, options.stepDelayMs);
                stats.tabsClicked++;
                interactionsThisPass++;
              }
            }

            // 3. Flipcards
            if (options.flipcards) {
              const cards = collectAll(document).filter((el) => {
                if (inQuizContainer(el)) return false;
                const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                const isCard =
                  cls.includes('flipcard__item') ||
                  cls.includes('flip-card') ||
                  (closestShadow(el, 'flipcard-view, [class*="flipcard"]') !== null &&
                    (el.tagName.toLowerCase() === 'button' || el.getAttribute('role') === 'button'));
                if (!isCard) return false;
                return (
                  !cls.includes('is-flipped') &&
                  !cls.includes('flipped') &&
                  el.getAttribute('aria-pressed') !== 'true'
                );
              });

              for (const card of cards) {
                await clickSafely(card, options.stepDelayMs);
                stats.flipcardsFlipped++;
                interactionsThisPass++;
              }
            }

            // 4. Transcripts / Show More (non-quiz only)
            if (options.transcripts) {
              const transcriptBtns = collectAll(document).filter((el) => {
                if (inQuizContainer(el)) return false;
                const tag = el.tagName.toLowerCase();
                if (tag !== 'button' && el.getAttribute('role') !== 'button') return false;
                if (el.getAttribute('aria-expanded') === 'true') return false;
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
                const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
                const label = `${txt} ${aria}`.trim();
                if (/\b(answer|feedback|solution|hint|submit|check|grade)\b/i.test(label)) {
                  return false;
                }
                return (
                  /^(show|view|open)\s+(transcript|more|details|notes)\b|^read more\b/i.test(txt) ||
                  /^(show|view|open)\s+(transcript|more|details|notes)\b|^read more\b/i.test(aria)
                );
              });

              for (const btn of transcriptBtns) {
                await clickSafely(btn, options.stepDelayMs);
                stats.transcriptsOpened++;
                interactionsThisPass++;
              }
            }

            // 5. Carousels / Narratives (only on pass 0)
            if (pass === 0 && options.carousels) {
              const carousels = collectAll(document).filter((el) => {
                if (inQuizContainer(el)) return false;
                const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                const tag = el.tagName.toLowerCase();
                if (tag === 'button' || tag === 'a' || tag === 'span' || tag === 'img') return false;
                if (tag === 'narrative-view') return true;
                if (cls.includes('__') || cls.includes('-btn') || cls.includes('control')) return false;
                const tokens = cls.split(/\s+/);
                return tokens.some(
                  (t) =>
                    t === 'narrative' ||
                    t === 'carousel' ||
                    t === 'slideshow' ||
                    t === 'narrative-component' ||
                    t === 'carousel-component',
                );
              });

              for (const carousel of carousels) {
                const findInside = (): Element[] => {
                  const list: Element[] = [];
                  const stack: Array<Element | ShadowRoot> = [carousel];
                  if (carousel.shadowRoot) stack.push(carousel.shadowRoot);
                  while (stack.length > 0) {
                    const cur = stack.pop();
                    if (!cur) continue;
                    const ch = cur.children;
                    for (let i = 0; i < ch.length; i++) {
                      const child = ch[i];
                      list.push(child);
                      if (child.shadowRoot) stack.push(child.shadowRoot);
                      stack.push(child);
                    }
                  }
                  return list;
                };

                let steppedWithNext = false;
                let previousSignature = carousel.textContent || '';
                for (let step = 0; step < 15; step++) {
                  const inside = findInside();
                  const nextBtn = inside.find((el) => {
                    const tag = el.tagName.toLowerCase();
                    if (tag !== 'button' && el.getAttribute('role') !== 'button') return false;
                    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
                      return false;
                    }
                    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                    const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                    const txt = (el.textContent || '').trim().toLowerCase();
                    return (
                      cls.includes('next') ||
                      cls.includes('right') ||
                      aria.includes('next') ||
                      txt === 'next' ||
                      txt === '>' ||
                      txt === '›'
                    );
                  });
                  if (!nextBtn) break;
                  await clickSafely(nextBtn, options.stepDelayMs);
                  stats.carouselSteps++;
                  interactionsThisPass++;
                  steppedWithNext = true;
                  const sig =
                    carousel.getAttribute('data-slide-index') ||
                    carousel.querySelector('[aria-current="true"], .is-active')?.textContent ||
                    carousel.textContent ||
                    '';
                  if (sig === previousSignature && step > 0) {
                    break;
                  }
                  previousSignature = sig;
                }

                // Fallback: click slide indicator dots/tabs if no next button existed
                if (!steppedWithNext) {
                  const indicators = findInside().filter((el) => {
                    const tag = el.tagName.toLowerCase();
                    if (tag !== 'button' && el.getAttribute('role') !== 'tab' && el.getAttribute('role') !== 'button') {
                      return false;
                    }
                    const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                    const isIndicator =
                      el.getAttribute('role') === 'tab' ||
                      cls.includes('dot') ||
                      cls.includes('indicator') ||
                      el.hasAttribute('data-slide') ||
                      el.hasAttribute('data-index');
                    const active =
                      el.getAttribute('aria-selected') === 'true' ||
                      el.getAttribute('aria-current') === 'true' ||
                      cls.includes('is-selected') ||
                      cls.includes('is-active') ||
                      cls.includes('active');
                    return isIndicator && !active;
                  });
                  for (const dot of indicators) {
                    await clickSafely(dot, options.stepDelayMs);
                    stats.carouselSteps++;
                    interactionsThisPass++;
                  }
                }
              }
            }

            // 6. Hotgraphics (only on pass 0)
            if (pass === 0 && options.hotgraphics) {
              const pins = collectAll(document).filter((el) => {
                if (inQuizContainer(el)) return false;
                const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                return (
                  cls.includes('hotgraphic__pin') ||
                  (el.tagName.toLowerCase() === 'button' &&
                    closestShadow(el, 'hotgraphic-view, [class*="hotgraphic"]') !== null &&
                    !cls.includes('close'))
                );
              });

              for (const pin of pins) {
                await clickSafely(pin, options.stepDelayMs);
                stats.hotgraphicsOpened++;
                interactionsThisPass++;

                const closeBtns = collectAll(document).filter((el) => {
                  const tag = el.tagName.toLowerCase();
                  if (tag !== 'button' && el.getAttribute('role') !== 'button') return false;
                  const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
                  const aria = (el.getAttribute('aria-label') || '').toLowerCase();
                  return (
                    cls.includes('notify__close-btn') ||
                    cls.includes('hotgraphic-popup__close') ||
                    cls.includes('popup-close') ||
                    aria.includes('close')
                  );
                });
                for (const closeBtn of closeBtns) {
                  const style = window.getComputedStyle(closeBtn);
                  if (style.display !== 'none' && style.visibility !== 'hidden') {
                    (closeBtn as HTMLElement).click();
                    await sleep(Math.min(200, options.stepDelayMs));
                  }
                }
              }
            }

            if (interactionsThisPass === 0) {
              break;
            }
          }

          // 7. Smooth scroll & viewport tracker triggers
          if (options.smoothScroll) {
            const scrollTargets: Element[] = [];
            for (const el of collectAll(document)) {
              const style = window.getComputedStyle(el);
              if (
                (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
                el.scrollHeight > el.clientHeight + 20
              ) {
                scrollTargets.push(el);
              }
            }

            const steps = 8;
            const docMax = Math.max(
              0,
              (document.scrollingElement?.scrollHeight || document.body?.scrollHeight || 0) -
                window.innerHeight,
            );
            if (docMax > 0) {
              for (let i = 1; i <= steps; i++) {
                window.scrollTo({ top: Math.round((docMax * i) / steps), behavior: 'smooth' });
                stats.scrollSteps++;
                await sleep(Math.min(160, options.stepDelayMs));
              }
              window.scrollTo({ top: docMax, behavior: 'instant' as ScrollBehavior });
              window.dispatchEvent(new Event('scroll'));
              window.dispatchEvent(new Event('resize'));
            }

            for (const container of scrollTargets) {
              const max = container.scrollHeight - container.clientHeight;
              for (let i = 1; i <= steps; i++) {
                container.scrollTop = Math.round((max * i) / steps);
                container.dispatchEvent(new Event('scroll', { bubbles: true }));
                stats.scrollSteps++;
                await sleep(Math.min(120, options.stepDelayMs));
              }
              container.scrollTop = max;
              container.dispatchEvent(new Event('scroll', { bubbles: true }));
            }
          }

          return stats;
        }, cfg);

        result.accordionsOpened += frameStats.accordionsOpened;
        result.tabsClicked += frameStats.tabsClicked;
        result.flipcardsFlipped += frameStats.flipcardsFlipped;
        result.carouselSteps += frameStats.carouselSteps;
        result.hotgraphicsOpened += frameStats.hotgraphicsOpened;
        result.transcriptsOpened += frameStats.transcriptsOpened;
        result.scrollSteps += frameStats.scrollSteps;
        result.passesRun = Math.max(result.passesRun, frameStats.passesRun);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes('Execution context was destroyed')) {
          result.errors.push(msg);
        }
      }
    }

    if (cfg.captureStudyNotes && !this.stopRequested) {
      try {
        const captured = await this.captureCurrentStudyNotes();
        result.studyNoteCaptured = captured !== null;
      } catch {
        result.studyNoteCaptured = false;
      }
    }

    this.lastSweep = result;
    this.log(
      'action',
      `Swept page (${result.passesRun} pass${result.passesRun === 1 ? '' : 'es'}): ${result.accordionsOpened} accordions, ${result.tabsClicked} tabs, ${result.flipcardsFlipped} flipcards, ${result.carouselSteps} carousel steps, ${result.hotgraphicsOpened} hotgraphics, ${result.transcriptsOpened} transcripts, ${result.scrollSteps} scroll steps.`,
    );
    this.emitState();
    return result;
  }

  /**
   * Click NetAcad's Next topic/module button across frames and open Shadow DOMs.
   */
  async clickNextTopic(page: Page): Promise<boolean> {
    const beforeUrl = page.url();
    const beforeTitle = await page.title();

    for (const frame of page.frames()) {
      try {
        const clicked = await frame.evaluate(() => {
          const collectAll = (root: Document | ShadowRoot): Element[] => {
            const out: Element[] = [];
            const stack: Array<Document | ShadowRoot | Element> = [root];
            while (stack.length > 0) {
              const node = stack.pop();
              if (!node) continue;
              const children = node.children;
              for (let i = 0; i < children.length; i++) {
                const el = children[i];
                out.push(el);
                if (el.shadowRoot) stack.push(el.shadowRoot);
                stack.push(el);
              }
            }
            return out;
          };

          const closestShadow = (start: Element, selector: string): Element | null => {
            let cur: Element | null = start;
            while (cur) {
              if (cur.matches(selector)) return cur;
              if (cur.parentElement) {
                cur = cur.parentElement;
              } else {
                const root = cur.getRootNode();
                cur = root instanceof ShadowRoot ? root.host : null;
              }
            }
            return null;
          };

          const candidates = collectAll(document).filter((el) => {
            const tag = el.tagName.toLowerCase();
            if (tag !== 'button' && tag !== 'a' && el.getAttribute('role') !== 'button') {
              return false;
            }
            if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
              return false;
            }
            if (
              closestShadow(
                el,
                '.mcq-component, .gmcq-component, .matching-component, .assessment, .narrative, .carousel, narrative-view',
              ) !== null
            ) {
              return false;
            }

            const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
            const testId = (el.getAttribute('data-testid') || '').toLowerCase();
            const aria = (el.getAttribute('aria-label') || '').trim();
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();

            return (
              cls.includes('next-btn') ||
              testId.includes('next') ||
              /^(next|next topic|next module|next page|continue)\b/i.test(text) ||
              /^(next|next topic|next module|next page|continue)\b/i.test(aria)
            );
          });

          if (candidates.length === 0) return false;
          // Prefer buttons at the bottom / main navigation rather than generic links
          const target = candidates[candidates.length - 1] as HTMLElement;
          target.click();
          return true;
        });

        if (clicked) {
          await page.waitForTimeout(1000);
          const afterUrl = page.url();
          const afterTitle = await page.title();
          if (afterUrl !== beforeUrl || afterTitle !== beforeTitle) {
            return true;
          }
          // Even for SPA hash/DOM swaps, return true since a next control was clicked.
          return true;
        }
      } catch {
        // Ignore inaccessible frames.
      }
    }

    return false;
  }

  /**
   * Launch background auto-run across remaining lesson pages.
   */
  startCourseRun(configOverride?: Partial<AutomationConfig>): void {
    if (this.runnerStatus === 'running') {
      throw new Error('Course automation is already running.');
    }
    if (!this.session.isOpen()) {
      throw new Error('Browser session is not open. Launch the browser first.');
    }
    if (configOverride) {
      this.updateConfig(configOverride);
    }

    this.pauseRequested = false;
    this.stopRequested = false;
    this.pagesProcessedThisRun = 0;
    this.runnerStatus = 'running';
    this.emitState();

    void this.runLoop().catch((error) => {
      const msg = error instanceof Error ? error.message : String(error);
      this.runnerStatus = 'error';
      this.log('error', `Course run failed: ${msg}`);
      this.emitState();
    });
  }

  private waitForUserResume(): Promise<'resume' | 'advance_resume' | 'stop'> {
    return new Promise((resolve) => {
      this.resumeResolver = resolve;
    });
  }

  /** Jump to the next incomplete non-assessment reading topic in the course outline. */
  async jumpToNextReadingTopic(): Promise<OutlineItem | null> {
    const page = this.session.getPage();
    const outline = await getCourseOutline(page, true);
    this.lastOutline = outline;
    const topics = outline.items.filter((i) => i.type === 'topic');
    const activeIdx = topics.findIndex((t) => t.active);
    const ordered =
      activeIdx >= 0 ? [...topics.slice(activeIdx + 1), ...topics.slice(0, activeIdx)] : topics;
    const candidate = ordered.find((t) => !t.completed && !t.isAssessment) ?? null;

    if (!candidate) {
      this.log('info', 'No remaining incomplete reading topics found in outline.');
      this.emitState();
      return null;
    }

    const ok = await navigateToOutlineItem(page, candidate.id, candidate.title);
    if (ok) {
      this.log('action', `Jumped to next reading topic: ${candidate.title}`);
      await this.refreshStatus();
    }
    this.emitState();
    return candidate;
  }

  /** Jump to the next incomplete graded quiz, exam, or lab in the course outline. */
  async jumpToNextAssessment(): Promise<OutlineItem | null> {
    const page = this.session.getPage();
    const outline = await getCourseOutline(page, true);
    this.lastOutline = outline;
    const candidate =
      outline.items.find((t) => t.type === 'topic' && t.isAssessment && !t.completed) ??
      outline.items.find((t) => t.type === 'topic' && t.isAssessment) ??
      null;

    if (!candidate) {
      this.log('info', 'No quizzes, exams, or labs found in the current outline.');
      this.emitState();
      return null;
    }

    const ok = await navigateToOutlineItem(page, candidate.id, candidate.title);
    if (ok) {
      this.log('action', `Jumped to manual quiz/lab: ${candidate.title}`);
      await this.refreshStatus();
    }
    this.emitState();
    return candidate;
  }

  /** Advance past the current assessment/page and resume automation. */
  async advanceAndResume(): Promise<boolean> {
    this.pauseRequested = false;
    if (this.resumeResolver) {
      const resolve = this.resumeResolver;
      this.resumeResolver = null;
      this.runnerStatus = 'running';
      this.log('info', 'Advancing past completed assessment and resuming automation.');
      this.emitState();
      resolve('advance_resume');
      return true;
    }

    const jumped = await this.jumpToNextReadingTopic();
    return jumped !== null;
  }

  pause(): void {
    if (this.runnerStatus === 'running') {
      this.pauseRequested = true;
      this.log('pause', 'Pause requested — pausing after current step.');
      this.emitState();
    }
  }

  resume(): void {
    this.pauseRequested = false;
    if (this.resumeResolver) {
      const resolve = this.resumeResolver;
      this.resumeResolver = null;
      this.runnerStatus = 'running';
      this.log('info', 'Resuming course automation.');
      this.emitState();
      resolve('resume');
    }
  }

  stop(): void {
    this.stopRequested = true;
    this.pauseRequested = false;
    if (this.resumeResolver) {
      const resolve = this.resumeResolver;
      this.resumeResolver = null;
      resolve('stop');
    }
    if (this.runnerStatus !== 'idle') {
      this.runnerStatus = 'idle';
      this.log('info', 'Course automation stopped.');
      this.emitState();
    }
  }

  private async runLoop(): Promise<void> {
    this.log('info', `Starting course automation (max ${this.config.maxPagesPerRun} pages).`);

    while (!this.stopRequested && this.pagesProcessedThisRun < this.config.maxPagesPerRun) {
      if (!this.session.isOpen()) {
        this.runnerStatus = 'idle';
        this.log('warn', 'Browser closed; stopping automation.');
        this.emitState();
        return;
      }

      if (this.pauseRequested) {
        this.runnerStatus = 'paused_user';
        this.log('pause', 'Paused by user. Click Resume to continue.');
        this.emitState();
        const decision = await this.waitForUserResume();
        if (decision === 'stop' || this.stopRequested) break;
      }

      const page = this.session.getPage();
      const guard = await detectGuard(page);
      this.lastGuard = guard;

      if (guard.kind === 'auth' || guard.kind === 'captcha') {
        this.runnerStatus = 'paused_auth';
        this.authState = guard.kind === 'captcha' ? 'captcha' : 'logged_out';
        this.log(
          'pause',
          `${guard.reason} Complete it manually in the Chromium window, then click Resume.`,
        );
        this.emitState();
        const decision = await this.waitForUserResume();
        if (decision === 'stop' || this.stopRequested) break;
        continue;
      }

      if (guard.kind === 'assessment') {
        if (this.config.onAssessment === 'pause') {
          this.runnerStatus = 'paused_assessment';
          this.log(
            'pause',
            `Paused at assessment/lab: ${guard.reason} Complete it manually in Chrome, then click "Finished — Advance & Resume" or Resume.`,
          );
          this.emitState();
          const decision = await this.waitForUserResume();
          if (decision === 'stop' || this.stopRequested) break;
          if (decision === 'advance_resume') {
            const advanced = await this.clickNextTopic(page);
            if (!advanced) {
              await this.jumpToNextReadingTopic();
            }
            await page.waitForTimeout(700);
          }
          continue;
        } else {
          this.log('warn', `Skipping assessment for manual completion later: ${guard.reason}`);
        }
      } else {
        await this.sweepCurrentPage();
      }

      if (this.stopRequested) break;

      this.pagesProcessedThisRun++;
      try {
        const outline = await getCourseOutline(page, false);
        this.lastOutline = outline;
        await this.recordSnapshot(outline);
      } catch {
        // Outline may not be mounted on standalone views.
      }

      let advanced = await this.clickNextTopic(page);
      if (!advanced && this.lastOutline) {
        const nextCandidate = this.lastOutline.items.find(
          (item) => item.type === 'topic' && !item.completed && !item.active && !item.isAssessment,
        );
        if (nextCandidate) {
          this.log('action', `Jumping to next incomplete topic: ${nextCandidate.title}`);
          advanced = await navigateToOutlineItem(page, nextCandidate.id, nextCandidate.title);
        }
      }

      if (!advanced) {
        this.runnerStatus = 'completed';
        this.log('info', 'No further topics found. Course automation completed.');
        this.emitState();
        return;
      }

      await page.waitForTimeout(700);
    }

    this.runnerStatus = this.stopRequested ? 'idle' : 'completed';
    this.log(
      'info',
      this.stopRequested
        ? 'Course automation stopped.'
        : `Completed run (${this.pagesProcessedThisRun} pages processed).`,
    );
    this.emitState();
  }
}
