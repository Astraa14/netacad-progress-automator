import type { Frame, Page } from 'playwright';
import type {
  AuthState,
  CourseInfo,
  CourseOutline,
  GuardAlert,
  LessonStudyNote,
  OutlineItem,
  PageInspection,
  StudyFlashcard,
  StudyTable,
} from '../types.js';

const AUTH_URL_PATTERNS = [
  'id.cisco.com',
  'auth.',
  '/login',
  '/signin',
  '/sso',
  'okta.com',
  'b2clogin.com',
];

const ASSESSMENT_TITLE_REGEX =
  /\b(quiz|exam|assessment|checkpoint|knowledge check|check your understanding|final test|module exam|practice exam|packet tracer|lab activity)\b/i;

export function isAssessmentTitle(text: string): boolean {
  return ASSESSMENT_TITLE_REGEX.test(text);
}

/**
 * Inspect URL, frames, and open Shadow DOM trees for login walls, CAPTCHAs,
 * or graded quizzes/exams/labs.
 */
export async function detectGuard(page: Page): Promise<GuardAlert> {
  const pageUrl = page.url();
  const lowerUrl = pageUrl.toLowerCase();

  if (AUTH_URL_PATTERNS.some((pattern) => lowerUrl.includes(pattern))) {
    return {
      kind: 'auth',
      reason: `Authentication / SSO page detected (${pageUrl}). Please log in manually in the browser window.`,
    };
  }

  for (const frame of page.frames()) {
    try {
      const frameUrl = frame.url().toLowerCase();
      if (
        frameUrl.includes('recaptcha') ||
        frameUrl.includes('hcaptcha') ||
        frameUrl.includes('turnstile')
      ) {
        return {
          kind: 'captcha',
          reason: `CAPTCHA challenge iframe detected (${frame.url()}). Please complete verification manually.`,
        };
      }

      const frameCheck = await frame.evaluate(() => {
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
              if (el.shadowRoot) {
                stack.push(el.shadowRoot);
              }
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

        const isVisible = (el: Element): boolean => {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const all = collectAll(document);

        // 1. CAPTCHA detection
        for (const el of all) {
          const tag = el.tagName.toLowerCase();
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const src = el.getAttribute('src')?.toLowerCase() || '';
          if (
            (tag === 'iframe' &&
              (src.includes('recaptcha') || src.includes('hcaptcha') || src.includes('turnstile'))) ||
            cls.includes('g-recaptcha') ||
            cls.includes('cf-turnstile') ||
            cls.includes('h-captcha') ||
            el.hasAttribute('data-sitekey')
          ) {
            return { kind: 'captcha' as const, reason: 'CAPTCHA widget detected on page.' };
          }
        }

        const bodyText = (document.body?.innerText || '').toLowerCase();
        if (
          bodyText.includes('verify you are human') ||
          bodyText.includes('complete the security check')
        ) {
          return { kind: 'captcha' as const, reason: 'Human verification gate detected on page.' };
        }

        // 2. Password / login form detection
        for (const el of all) {
          if (
            el.tagName.toLowerCase() === 'input' &&
            el.getAttribute('type')?.toLowerCase() === 'password' &&
            isVisible(el)
          ) {
            return { kind: 'auth' as const, reason: 'Login password form detected.' };
          }
        }

        // 3. Quiz / Exam / Assessment DOM detection
        const assessmentSelectors = [
          '.mcq-component',
          '.gmcq-component',
          '.matching-component',
          '.slider-component',
          '.textinput-component',
          '.assessment',
          'mcq-view',
          'gmcq-view',
          'matching-view',
          'assessment-results-view',
        ];
        for (const el of all) {
          const tag = el.tagName.toLowerCase();
          if (assessmentSelectors.some((sel) => (sel.startsWith('.') ? el.classList.contains(sel.slice(1)) : tag === sel))) {
            return {
              kind: 'assessment' as const,
              reason: `Interactive assessment component (${tag}) detected.`,
            };
          }
        }

        const visibleRadios = all.filter(
          (el) =>
            el.tagName.toLowerCase() === 'input' &&
            el.getAttribute('type')?.toLowerCase() === 'radio' &&
            isVisible(el),
        );
        if (visibleRadios.length >= 2) {
          const submitBtn = all.find((el) => {
            if (el.tagName.toLowerCase() !== 'button' && el.getAttribute('role') !== 'button') {
              return false;
            }
            const txt = (el.textContent || '').trim();
            return /^(submit|check|show feedback|grade|start exam|take assessment)\b/i.test(txt);
          });
          if (submitBtn) {
            return {
              kind: 'assessment' as const,
              reason: 'Radio-button question with assessment submit button detected.',
            };
          }
        }

        // 4. Title / active heading assessment keyword detection
        const headings = all
          .filter((el) => /^h[1-3]$/.test(el.tagName.toLowerCase()) && isVisible(el))
          .map((el) => (el.textContent || '').trim())
          .filter(Boolean);

        return {
          kind: 'none' as const,
          reason: '',
          headings,
          title: document.title || '',
        };
      });

      if (frameCheck.kind !== 'none') {
        return { kind: frameCheck.kind, reason: frameCheck.reason };
      }

      const titleMatch =
        ASSESSMENT_TITLE_REGEX.test(pageUrl) ||
        ASSESSMENT_TITLE_REGEX.test(frameCheck.title || '') ||
        (frameCheck.headings || []).some((h) => ASSESSMENT_TITLE_REGEX.test(h));

      if (titleMatch) {
        const label = frameCheck.headings?.[0] || frameCheck.title || pageUrl;
        return {
          kind: 'assessment',
          reason: `Assessment/Quiz/Lab heading detected: "${label}".`,
        };
      }
    } catch {
      // Ignore detached or cross-origin frames.
    }
  }

  return { kind: 'none', reason: '' };
}

/**
 * Determine whether the persistent browser session is logged into NetAcad.
 */
export async function checkAuthState(page: Page): Promise<AuthState> {
  const guard = await detectGuard(page);
  if (guard.kind === 'captcha') return 'captcha';
  if (guard.kind === 'auth') return 'logged_out';

  const url = page.url().toLowerCase();
  if (
    url.includes('my-learning') ||
    url.includes('/dashboard') ||
    url.includes('/launch') ||
    url.includes('/courses/')
  ) {
    return 'logged_in';
  }

  for (const frame of page.frames()) {
    try {
      const state = await frame.evaluate(() => {
        const text = (document.body?.innerText || '').toLowerCase();
        const hasLoginCta = Array.from(document.querySelectorAll('a, button')).some((el) => {
          const label = (el.textContent || '').trim().toLowerCase();
          return label === 'log in' || label === 'login' || label === 'sign in';
        });
        const hasUserIndicator =
          document.querySelector('[aria-label*="profile" i], [aria-label*="account" i], [class*="avatar"], [class*="course-card"]') !==
            null ||
          text.includes('my learning') ||
          text.includes('resume course') ||
          text.includes('launch course');

        if (hasUserIndicator && !hasLoginCta) return 'logged_in';
        if (hasLoginCta) return 'logged_out';
        return 'unknown';
      });
      if (state !== 'unknown') return state;
    } catch {
      // Ignore inaccessible frames.
    }
  }

  return 'unknown';
}

/**
 * Scrape enrolled courses and completion % from the NetAcad dashboard / My Learning page.
 */
export async function listCourses(page: Page): Promise<CourseInfo[]> {
  const results: CourseInfo[] = [];
  const seen = new Set<string>();

  for (const frame of page.frames()) {
    try {
      const found = await frame.evaluate(() => {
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

        const all = collectAll(document);
        const candidates = all.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const testId = (el.getAttribute('data-testid') || '').toLowerCase();
          const tag = el.tagName.toLowerCase();
          if (cls.includes('course-card') || cls.includes('course_card') || testId.includes('course')) {
            return true;
          }
          if (tag === 'article' || tag === 'li') {
            const text = el.textContent || '';
            return /\b\d{1,3}\s*%/.test(text) && (el.querySelector('a, button') !== null);
          }
          return false;
        });

        const parsed: Array<{
          title: string;
          progressPercent: number | null;
          url: string | null;
          statusText: string;
        }> = [];

        for (const card of candidates) {
          const heading = card.querySelector('h1, h2, h3, h4, [class*="title"], a');
          const rawTitle = (heading?.textContent || '').replace(/\s+/g, ' ').trim();
          if (!rawTitle || rawTitle.length < 3 || rawTitle.length > 180) continue;

          const cardText = (card.textContent || '').replace(/\s+/g, ' ').trim();
          let progressPercent: number | null = null;
          const pctMatch = cardText.match(/\b(\d{1,3})\s*%/);
          if (pctMatch) {
            const val = Number(pctMatch[1]);
            if (val >= 0 && val <= 100) progressPercent = val;
          } else {
            const bar = card.querySelector('[role="progressbar"][aria-valuenow]');
            const now = bar?.getAttribute('aria-valuenow');
            if (now && !Number.isNaN(Number(now))) {
              progressPercent = Math.max(0, Math.min(100, Math.round(Number(now))));
            }
          }

          const linkEl = card.querySelector('a[href]');
          const href = linkEl ? (linkEl as HTMLAnchorElement).href : null;
          parsed.push({
            title: rawTitle,
            progressPercent,
            url: href,
            statusText: cardText.slice(0, 120),
          });
        }

        // Also capture standalone course launch links if no cards matched
        if (parsed.length === 0) {
          for (const el of all) {
            if (el.tagName.toLowerCase() === 'a') {
              const href = (el as HTMLAnchorElement).href || '';
              if (href.includes('/courses/') || href.includes('/launch')) {
                const title = (el.textContent || '').replace(/\s+/g, ' ').trim();
                if (title.length >= 3) {
                  parsed.push({ title, progressPercent: null, url: href, statusText: title });
                }
              }
            }
          }
        }

        return parsed;
      });

      for (const item of found) {
        const key = `${item.title.toLowerCase()}|${item.url ?? ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            id: `course-${results.length + 1}`,
            title: item.title,
            progressPercent: item.progressPercent,
            url: item.url,
            statusText: item.statusText,
          });
        }
      }
    } catch {
      // Ignore inaccessible frames.
    }
  }

  return results;
}

/**
 * Open a course by URL or by clicking its matching card/button across frames & Shadow DOM.
 */
export async function openCourse(
  page: Page,
  course: { url?: string | null; title?: string },
): Promise<boolean> {
  if (course.url && /^https?:\/\//i.test(course.url)) {
    await page.goto(course.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(800);
    return true;
  }

  if (!course.title) return false;
  const targetTitle = course.title.trim().toLowerCase();

  for (const frame of page.frames()) {
    try {
      const clicked = await frame.evaluate((needle) => {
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

        const all = collectAll(document);
        for (const el of all) {
          const tag = el.tagName.toLowerCase();
          if (tag === 'a' || tag === 'button' || el.getAttribute('role') === 'button') {
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
            if (text.includes(needle)) {
              (el as HTMLElement).click();
              return true;
            }
          }
        }
        return false;
      }, targetTitle);

      if (clicked) {
        await page.waitForTimeout(1000);
        return true;
      }
    } catch {
      // Ignore inaccessible frames.
    }
  }

  return false;
}

/**
 * Read the open course outline / sidebar TOC across all frames and open Shadow DOMs.
 */
export async function getCourseOutline(page: Page, expandModules = true): Promise<CourseOutline> {
  const frames = page.frames();
  const collectedItems: OutlineItem[] = [];
  let courseTitle = '';
  let reportedPercent: number | null = null;

  for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
    const frame = frames[frameIndex];
    try {
      if (expandModules) {
        await frame.evaluate(() => {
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

          const all = collectAll(document);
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
          for (const el of all) {
            const inOutline =
              closestShadow(el, 'nav, [role="navigation"], [class*="drawer"], [class*="outline"], [class*="toc"], [class*="curriculum"], [class*="course-index"], drawer-view, course-index-view') !==
              null;
            if (inOutline && el.getAttribute('aria-expanded') === 'false') {
              (el as HTMLElement).click();
            }
          }
        });
        await page.waitForTimeout(250);
      }

      const frameResult = await frame.evaluate((fIdx) => {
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

        const all = collectAll(document);
        const outlineContainers = all.filter((el) => {
          const tag = el.tagName.toLowerCase();
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const role = (el.getAttribute('role') || '').toLowerCase();
          return (
            tag === 'drawer-view' ||
            tag === 'course-index-view' ||
            cls.includes('drawer') ||
            cls.includes('outline') ||
            cls.includes('toc') ||
            cls.includes('curriculum') ||
            cls.includes('course-index') ||
            (tag === 'nav' && (el.querySelectorAll('li, a, button').length >= 2)) ||
            (role === 'navigation' && el.querySelectorAll('li, a, button').length >= 2)
          );
        });

        let foundTitle = '';
        const titleEl = all.find((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          return cls.includes('course-title') || el.tagName.toLowerCase() === 'h1';
        });
        if (titleEl) {
          foundTitle = (titleEl.textContent || '').replace(/\s+/g, ' ').trim();
        }
        if (!foundTitle) foundTitle = (document.title || '').trim();

        let pct: number | null = null;
        for (const el of all) {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const role = (el.getAttribute('role') || '').toLowerCase();
          if (cls.includes('progress') || role === 'progressbar') {
            const ariaNow = el.getAttribute('aria-valuenow');
            if (ariaNow && !Number.isNaN(Number(ariaNow))) {
              pct = Math.max(0, Math.min(100, Math.round(Number(ariaNow))));
              break;
            }
            const m = (el.textContent || '').match(/\b(\d{1,3})\s*%/);
            if (m) {
              const val = Number(m[1]);
              if (val >= 0 && val <= 100) {
                pct = val;
                break;
              }
            }
          }
        }

        const rawItems: Array<{
          id: string;
          title: string;
          type: 'module' | 'topic';
          completed: boolean;
          active: boolean;
          frameIndex: number;
        }> = [];
        const seenElements = new Set<Element>();

        for (const container of outlineContainers) {
          const candidates = collectAll(container as unknown as Document).length
            ? []
            : [];
          void candidates;

          const descendants: Element[] = [];
          const stack: Array<Element | ShadowRoot> = [container];
          while (stack.length > 0) {
            const cur = stack.pop();
            if (!cur) continue;
            const ch = cur.children;
            for (let i = 0; i < ch.length; i++) {
              const child = ch[i];
              descendants.push(child);
              if (child.shadowRoot) stack.push(child.shadowRoot);
              stack.push(child);
            }
          }

          for (const el of descendants) {
            if (seenElements.has(el)) continue;
            const tag = el.tagName.toLowerCase();
            const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
            const isOutlineItem =
              el.hasAttribute('data-outline-id') ||
              cls.includes('outline-item') ||
              cls.includes('topic-item') ||
              cls.includes('module-item') ||
              cls.includes('drawer__item') ||
              cls.includes('toc-item') ||
              (tag === 'li' &&
                (el.querySelector('a, button') !== null ||
                  el.hasAttribute('data-complete') ||
                  el.hasAttribute('data-type')));

            if (!isOutlineItem) continue;
            seenElements.add(el);

            const dataType = (el.getAttribute('data-type') || '').toLowerCase();
            const isModule =
              dataType === 'module' ||
              cls.includes('module-item') ||
              cls.includes('drawer__group') ||
              (el.getAttribute('aria-expanded') !== null && el.querySelectorAll('li').length > 0);

            // Extract clean label without nested child items when module
            let label = '';
            const labelNode = el.querySelector(
              ':scope > a, :scope > button, :scope > span, :scope > .title, [class*="item-title"]',
            );
            if (labelNode) {
              label = (labelNode.textContent || '').replace(/\s+/g, ' ').trim();
            } else if (!isModule) {
              label = (el.textContent || '').replace(/\s+/g, ' ').trim();
            }

            if (!label || label.length < 2) continue;

            const ariaLabel = (el.getAttribute('aria-label') || '').toLowerCase();
            const completed =
              el.getAttribute('data-complete') === 'true' ||
              cls.includes('is-complete') ||
              cls.includes('completed') ||
              ariaLabel.includes('complete') ||
              el.querySelector(
                '[data-complete="true"], .is-complete, .completed, .fa-check, [aria-label*="complete" i], [class*="checkmark"]',
              ) !== null;

            const active =
              el.getAttribute('aria-current') === 'page' ||
              el.getAttribute('aria-current') === 'true' ||
              cls.includes('is-active') ||
              cls.includes('active') ||
              cls.includes('current') ||
              el.querySelector('[aria-current="page"], .is-active, .active') !== null;

            rawItems.push({
              id: el.getAttribute('data-outline-id') || `f${fIdx}:outline-${rawItems.length}`,
              title: label,
              type: isModule ? 'module' : 'topic',
              completed,
              active,
              frameIndex: fIdx,
            });
          }
        }

        return { foundTitle, pct, rawItems };
      }, frameIndex);

      if (!courseTitle && frameResult.foundTitle) {
        courseTitle = frameResult.foundTitle;
      }
      if (reportedPercent === null && frameResult.pct !== null) {
        reportedPercent = frameResult.pct;
      }

      for (const item of frameResult.rawItems) {
        collectedItems.push({
          ...item,
          isAssessment: isAssessmentTitle(item.title),
        });
      }
    } catch {
      // Ignore inaccessible frames.
    }
  }

  // Deduplicate items with identical title+type
  const uniqueItems: OutlineItem[] = [];
  const seenKey = new Set<string>();
  for (const item of collectedItems) {
    const key = `${item.type}:${item.title.toLowerCase()}`;
    if (!seenKey.has(key)) {
      seenKey.add(key);
      uniqueItems.push(item);
    }
  }

  const topics = uniqueItems.filter((i) => i.type === 'topic');
  const completedTopics = topics.filter((i) => i.completed).length;
  const totalTopics = topics.length;
  const readingList = topics.filter((i) => !i.isAssessment);
  const readingTopics = readingList.length;
  const completedReadingTopics = readingList.filter((i) => i.completed).length;
  const readingPercent =
    readingTopics > 0
      ? Math.round((completedReadingTopics / readingTopics) * 100)
      : totalTopics > 0
        ? 100
        : 0;
  const assessmentList = topics.filter((i) => i.isAssessment);
  const assessmentTopics = assessmentList.length;
  const completedAssessmentTopics = assessmentList.filter((i) => i.completed).length;
  const computedPercent = totalTopics > 0 ? Math.round((completedTopics / totalTopics) * 100) : 0;

  return {
    courseTitle: courseTitle || (await page.title()) || 'Cisco NetAcad Course',
    url: page.url(),
    totalTopics,
    completedTopics,
    readingTopics,
    completedReadingTopics,
    readingPercent,
    assessmentTopics,
    completedAssessmentTopics,
    computedPercent,
    reportedPercent,
    items: uniqueItems,
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Click a specific outline item by its generated id or title fallback.
 */
export async function navigateToOutlineItem(
  page: Page,
  itemId: string,
  titleFallback?: string,
): Promise<boolean> {
  const frames = page.frames();
  for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
    const frame = frames[frameIndex];
    try {
      const clicked = await frame.evaluate(
        ({ id, fallback, fIdx }) => {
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

          const all = collectAll(document);
          const direct = all.find((el) => el.getAttribute('data-outline-id') === id);
          if (direct) {
            const target = (direct.querySelector('a, button') as HTMLElement | null) || (direct as HTMLElement);
            target.click();
            return true;
          }

          // Reconstruct positional match if id uses f<idx>:outline-<num>
          const match = id.match(/^f(\d+):outline-(\d+)$/);
          if (match && Number(match[1]) === fIdx) {
            const idx = Number(match[2]);
            const candidates = all.filter((el) => {
              const tag = el.tagName.toLowerCase();
              const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
              return (
                cls.includes('outline-item') ||
                cls.includes('topic-item') ||
                cls.includes('module-item') ||
                cls.includes('drawer__item') ||
                cls.includes('toc-item') ||
                (tag === 'li' &&
                  el.closest('nav, [role="navigation"], [class*="drawer"], [class*="outline"], [class*="toc"]') !== null &&
                  el.querySelector('a, button') !== null)
              );
            });
            if (candidates[idx]) {
              const target =
                (candidates[idx].querySelector('a, button') as HTMLElement | null) ||
                (candidates[idx] as HTMLElement);
              target.click();
              return true;
            }
          }

          if (fallback) {
            const needle = fallback.trim().toLowerCase();
            for (const el of all) {
              if (
                el.closest('nav, [role="navigation"], [class*="drawer"], [class*="outline"], [class*="toc"]') !== null &&
                (el.tagName.toLowerCase() === 'a' || el.tagName.toLowerCase() === 'button')
              ) {
                const txt = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (txt === needle || txt.includes(needle)) {
                  (el as HTMLElement).click();
                  return true;
                }
              }
            }
          }

          return false;
        },
        { id: itemId, fallback: titleFallback ?? '', fIdx: frameIndex },
      );

      if (clicked) {
        await page.waitForTimeout(800);
        return true;
      }
    } catch {
      // Ignore inaccessible frames.
    }
  }

  return false;
}

/**
 * Deep-inspect the active NetAcad page across all frames and open Shadow DOMs.
 */
export async function inspectCurrentPage(page: Page): Promise<PageInspection> {
  const guard = await detectGuard(page);
  const headings: string[] = [];
  const resources: Array<{ label: string; href: string }> = [];
  const textParts: string[] = [];
  const widgets = {
    accordions: { total: 0, collapsed: 0 },
    tabs: { total: 0, unselected: 0 },
    flipcards: { total: 0, unflipped: 0 },
    carousels: { total: 0 },
    hotgraphics: { total: 0 },
    transcripts: { total: 0, collapsed: 0 },
    media: { total: 0 },
  };

  const frames: Frame[] = page.frames();
  for (const frame of frames) {
    try {
      const data = await frame.evaluate(() => {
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

        const all = collectAll(document);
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

        const localHeadings = all
          .filter((el) => /^h[1-3]$/.test(el.tagName.toLowerCase()))
          .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);

        // Accordions
        const accBtns = all.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const tag = el.tagName.toLowerCase();
          return (
            cls.includes('accordion__item-btn') ||
            (tag === 'button' && el.hasAttribute('aria-expanded') && closestShadow(el, '[class*="accordion"], accordion-view') !== null) ||
            (tag === 'summary' && el.parentElement?.tagName.toLowerCase() === 'details')
          );
        });
        const accCollapsed = accBtns.filter((el) => {
          if (el.tagName.toLowerCase() === 'summary') {
            return !el.parentElement?.hasAttribute('open');
          }
          return el.getAttribute('aria-expanded') === 'false';
        });

        // Tabs
        const tabBtns = all.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const role = (el.getAttribute('role') || '').toLowerCase();
          return (
            role === 'tab' ||
            cls.includes('tabs-nav__item-btn') ||
            (el.tagName.toLowerCase() === 'button' && closestShadow(el, '[class*="tabs"], tabs-view') !== null)
          );
        });
        const tabUnselected = tabBtns.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          return el.getAttribute('aria-selected') !== 'true' && !cls.includes('is-selected') && !cls.includes('active');
        });

        // Flipcards
        const flipEls = all.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          return (
            cls.includes('flipcard__item') ||
            cls.includes('flip-card') ||
            (closestShadow(el, 'flipcard-view, [class*="flipcard"]') !== null &&
              (el.tagName.toLowerCase() === 'button' || el.getAttribute('role') === 'button'))
          );
        });
        const flipUnflipped = flipEls.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          return !cls.includes('is-flipped') && !cls.includes('flipped') && el.getAttribute('aria-pressed') !== 'true';
        });

        // Carousels / Narratives (container elements only, excluding child buttons/slides)
        const carouselEls = all.filter((el) => {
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

        // Hotgraphics
        const hotgraphicPins = all.filter((el) => {
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          return (
            cls.includes('hotgraphic__pin') ||
            (el.tagName.toLowerCase() === 'button' &&
              closestShadow(el, 'hotgraphic-view, [class*="hotgraphic"]') !== null &&
              !cls.includes('close'))
          );
        });

        // Transcripts / Show More toggles (strictly non-quiz)
        const transcriptEls = all.filter((el) => {
          const tag = el.tagName.toLowerCase();
          if (tag !== 'button' && el.getAttribute('role') !== 'button') return false;
          if (
            closestShadow(
              el,
              '.mcq-component, .gmcq-component, .matching-component, .slider-component, .textinput-component, .assessment, mcq-view, gmcq-view, matching-view',
            ) !== null
          ) {
            return false;
          }
          const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
          const aria = (el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const label = `${txt} ${aria}`.trim();
          if (/\b(answer|feedback|solution|hint|submit|check|grade)\b/i.test(label)) {
            return false;
          }
          return /^(show|view|open)\s+(transcript|more|details|notes)\b|^read more\b/i.test(txt) ||
            /^(show|view|open)\s+(transcript|more|details|notes)\b|^read more\b/i.test(aria);
        });
        const transcriptCollapsed = transcriptEls.filter(
          (el) => el.getAttribute('aria-expanded') !== 'true',
        );

        // Media
        const mediaEls = all.filter((el) => {
          const tag = el.tagName.toLowerCase();
          const src = (el.getAttribute('src') || '').toLowerCase();
          return (
            tag === 'video' ||
            tag === 'audio' ||
            (tag === 'iframe' && (src.includes('vimeo') || src.includes('youtube')))
          );
        });

        // Resources (.pka, .pkt, .pdf)
        const localResources: Array<{ label: string; href: string }> = [];
        for (const el of all) {
          if (el.tagName.toLowerCase() === 'a') {
            const href = (el as HTMLAnchorElement).href || '';
            if (/\.(pka|pkt|pdf)(\?|$)/i.test(href)) {
              const label = (el.textContent || '').replace(/\s+/g, ' ').trim() || href;
              localResources.push({ label, href });
            }
          }
        }

        const prose = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1500);

        return {
          localHeadings,
          accTotal: accBtns.length,
          accCollapsed: accCollapsed.length,
          tabTotal: tabBtns.length,
          tabUnselected: tabUnselected.length,
          flipTotal: flipEls.length,
          flipUnflipped: flipUnflipped.length,
          carouselTotal: carouselEls.length,
          hotgraphicTotal: hotgraphicPins.length,
          transcriptTotal: transcriptEls.length,
          transcriptCollapsed: transcriptCollapsed.length,
          mediaTotal: mediaEls.length,
          localResources,
          prose,
        };
      });

      for (const h of data.localHeadings) {
        if (!headings.includes(h)) headings.push(h);
      }
      widgets.accordions.total += data.accTotal;
      widgets.accordions.collapsed += data.accCollapsed;
      widgets.tabs.total += data.tabTotal;
      widgets.tabs.unselected += data.tabUnselected;
      widgets.flipcards.total += data.flipTotal;
      widgets.flipcards.unflipped += data.flipUnflipped;
      widgets.carousels.total += data.carouselTotal;
      widgets.hotgraphics.total += data.hotgraphicTotal;
      widgets.transcripts.total += data.transcriptTotal;
      widgets.transcripts.collapsed += data.transcriptCollapsed;
      widgets.media.total += data.mediaTotal;

      for (const res of data.localResources) {
        if (!resources.some((r) => r.href === res.href)) {
          resources.push(res);
        }
      }
      if (data.prose) textParts.push(data.prose);
    } catch {
      // Ignore inaccessible frames.
    }
  }

  return {
    url: page.url(),
    title: await page.title(),
    headings: headings.slice(0, 15),
    guard,
    widgets,
    resources,
    textExcerpt: textParts.join('\n').slice(0, 1500),
  };
}

/**
 * Extract structured lesson headings, key paragraphs, flashcards (from accordions,
 * flipcards, and definition lists), tables, and downloadable resources across all
 * frames and open Shadow DOMs.
 */
export async function extractStudyNotes(page: Page): Promise<LessonStudyNote> {
  const headings: string[] = [];
  const paragraphs: string[] = [];
  const flashcards: StudyFlashcard[] = [];
  const tables: StudyTable[] = [];
  const resources: Array<{ label: string; href: string }> = [];

  const seenHeadings = new Set<string>();
  const seenParagraphs = new Set<string>();
  const seenFlashcardFronts = new Set<string>();

  for (const frame of page.frames()) {
    try {
      const frameNotes = await frame.evaluate(() => {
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

        const isExcluded = (el: Element): boolean =>
          closestShadow(
            el,
            'nav, [role="navigation"], [class*="drawer"], [class*="outline"], [class*="toc"], [class*="curriculum"], [class*="course-index"], drawer-view, course-index-view, .mcq-component, .gmcq-component, .matching-component, .slider-component, .textinput-component, .assessment, mcq-view, gmcq-view, matching-view',
          ) !== null;

        const clean = (s: string | null | undefined): string =>
          (s || '').replace(/\s+/g, ' ').trim();

        const all = collectAll(document);

        const localHeadings: string[] = [];
        for (const el of all) {
          if (isExcluded(el)) continue;
          if (/^h[1-3]$/.test(el.tagName.toLowerCase())) {
            const txt = clean(el.textContent);
            if (txt && txt.length >= 2) localHeadings.push(txt);
          }
        }

        const localParagraphs: string[] = [];
        for (const el of all) {
          if (isExcluded(el)) continue;
          const tag = el.tagName.toLowerCase();
          if (tag === 'p' || (tag === 'li' && el.querySelector('a, button') === null)) {
            const txt = clean(el.textContent);
            if (txt.length >= 25 && txt.length <= 600) {
              localParagraphs.push(txt);
            }
          }
        }

        const localFlashcards: Array<{
          front: string;
          back: string;
          source: 'accordion' | 'flipcard' | 'definition';
        }> = [];

        // 1. Accordions & <details>
        for (const el of all) {
          if (isExcluded(el)) continue;
          const tag = el.tagName.toLowerCase();
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';

          if (tag === 'summary' && el.parentElement?.tagName.toLowerCase() === 'details') {
            const front = clean(el.textContent);
            const fullText = clean(el.parentElement.textContent);
            const back = fullText.startsWith(front)
              ? clean(fullText.slice(front.length))
              : fullText;
            if (front && back) {
              localFlashcards.push({ front, back, source: 'accordion' });
            }
            continue;
          }

          const isAccBtn =
            cls.includes('accordion__item-btn') ||
            (tag === 'button' &&
              el.hasAttribute('aria-expanded') &&
              closestShadow(el, '[class*="accordion"], accordion-view') !== null);

          if (isAccBtn) {
            const front = clean(el.textContent);
            let back = '';
            const controlsId = el.getAttribute('aria-controls');
            if (controlsId) {
              const root = el.getRootNode();
              const controlled =
                (root instanceof ShadowRoot || root instanceof Document
                  ? root.getElementById(controlsId)
                  : null) || document.getElementById(controlsId);
              if (controlled) back = clean(controlled.textContent);
            }
            if (!back) {
              const sib = el.nextElementSibling;
              if (sib) {
                const sibCls = typeof sib.className === 'string' ? sib.className.toLowerCase() : '';
                if (
                  sibCls.includes('body') ||
                  sibCls.includes('content') ||
                  sibCls.includes('panel') ||
                  sib.getAttribute('role') === 'region'
                ) {
                  back = clean(sib.textContent);
                }
              }
            }
            if (!back && el.parentElement) {
              const bodyEl = el.parentElement.querySelector(
                '.accordion__item-body, [class*="item-body"], [class*="accordion-body"], [role="region"]',
              );
              if (bodyEl) back = clean(bodyEl.textContent);
            }
            if (front && back && front !== back) {
              localFlashcards.push({ front, back, source: 'accordion' });
            }
          }
        }

        // 2. Flipcards
        for (const el of all) {
          if (isExcluded(el)) continue;
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          const isCard =
            cls.includes('flipcard__item') ||
            cls.includes('flip-card') ||
            (closestShadow(el, 'flipcard-view, [class*="flipcard"]') !== null &&
              (el.tagName.toLowerCase() === 'button' || el.getAttribute('role') === 'button'));
          if (!isCard) continue;

          const frontAttr = clean(el.getAttribute('data-front'));
          const backAttr = clean(el.getAttribute('data-back'));
          const frontEl = el.querySelector('.flipcard__front, [class*="front"]');
          const backEl = el.querySelector('.flipcard__back, [class*="back"]');
          const front = frontAttr || clean(frontEl?.textContent);
          const back = backAttr || clean(backEl?.textContent);
          if (front && back && front !== back) {
            localFlashcards.push({ front, back, source: 'flipcard' });
          }
        }

        // 3. Definition lists (<dl><dt><dd>)
        for (const el of all) {
          if (isExcluded(el) || el.tagName.toLowerCase() !== 'dl') continue;
          let currentTerm = '';
          for (let i = 0; i < el.children.length; i++) {
            const child = el.children[i];
            const tag = child.tagName.toLowerCase();
            if (tag === 'dt') {
              currentTerm = clean(child.textContent);
            } else if (tag === 'dd' && currentTerm) {
              const def = clean(child.textContent);
              if (def) {
                localFlashcards.push({ front: currentTerm, back: def, source: 'definition' });
              }
            }
          }
        }

        // 4. Tables
        const localTables: Array<{ caption?: string; headers: string[]; rows: string[][] }> = [];
        for (const el of all) {
          if (isExcluded(el) || el.tagName.toLowerCase() !== 'table') continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;

          const caption = clean(el.querySelector('caption')?.textContent) || undefined;
          let headers = Array.from(el.querySelectorAll('thead th, thead td'))
            .map((cell) => clean(cell.textContent))
            .filter((t) => t.length > 0);

          const bodyRows = Array.from(el.querySelectorAll('tbody tr'));
          const targetRows = bodyRows.length > 0 ? bodyRows : Array.from(el.querySelectorAll('tr'));
          const rows: string[][] = [];

          for (const tr of targetRows) {
            if (tr.closest('thead')) continue;
            const ths = Array.from(tr.querySelectorAll('th')).map((c) => clean(c.textContent));
            const tds = Array.from(tr.querySelectorAll('td')).map((c) => clean(c.textContent));
            if (headers.length === 0 && ths.length > 0 && tds.length === 0) {
              headers = ths;
              continue;
            }
            const cells = Array.from(tr.children).map((c) => clean(c.textContent));
            if (cells.some(Boolean)) {
              rows.push(cells);
            }
            if (rows.length >= 50) break;
          }

          if (headers.length > 0 || rows.length > 0) {
            localTables.push({ caption, headers, rows });
          }
        }

        // 5. Resources (.pka, .pkt, .pdf)
        const localResources: Array<{ label: string; href: string }> = [];
        for (const el of all) {
          if (el.tagName.toLowerCase() === 'a') {
            const href = (el as HTMLAnchorElement).href || '';
            if (/\.(pka|pkt|pdf)(\?|$)/i.test(href)) {
              const label = clean(el.textContent) || href;
              localResources.push({ label, href });
            }
          }
        }

        return {
          localHeadings,
          localParagraphs,
          localFlashcards,
          localTables,
          localResources,
        };
      });

      for (const h of frameNotes.localHeadings) {
        const key = h.toLowerCase();
        if (!seenHeadings.has(key)) {
          seenHeadings.add(key);
          headings.push(h);
        }
      }
      for (const p of frameNotes.localParagraphs) {
        const key = p.toLowerCase();
        if (!seenParagraphs.has(key) && paragraphs.length < 25) {
          seenParagraphs.add(key);
          paragraphs.push(p);
        }
      }
      for (const card of frameNotes.localFlashcards) {
        const key = card.front.toLowerCase();
        if (!seenFlashcardFronts.has(key)) {
          seenFlashcardFronts.add(key);
          flashcards.push(card);
        }
      }
      for (const tbl of frameNotes.localTables) {
        tables.push(tbl);
      }
      for (const res of frameNotes.localResources) {
        if (!resources.some((r) => r.href === res.href)) {
          resources.push(res);
        }
      }
    } catch {
      // Ignore inaccessible frames.
    }
  }

  const pageTitle = (await page.title()) || headings[0] || 'NetAcad Lesson';
  return {
    id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    capturedAt: new Date().toISOString(),
    url: page.url(),
    title: headings[0] || pageTitle,
    headings: headings.slice(0, 20),
    paragraphs,
    flashcards,
    tables,
    resources,
  };
}
