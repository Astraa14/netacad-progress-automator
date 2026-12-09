import express, { type Express, type Request, type Response } from 'express';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NetAcadAutomator } from './browser/automator.js';
import { listCourses, navigateToOutlineItem, openCourse } from './browser/netacadScraper.js';
import { BrowserSession } from './browser/session.js';
import { ProgressStore } from './storage/progressStore.js';
import { StudyStore } from './storage/studyStore.js';
import type { AutomationConfig, BrowserLaunchConfig, BrowserLaunchMode } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface CreateAppOptions {
  profileDir?: string;
  progressFilePath?: string;
  studyFilePath?: string;
  headless?: boolean;
  allowLocalhost?: boolean;
  publicDir?: string;
}

export interface AppContext {
  app: Express;
  session: BrowserSession;
  store: ProgressStore;
  studyStore: StudyStore;
  automator: NetAcadAutomator;
  closeAll: () => Promise<void>;
}

/**
 * Create the Express app and wire Playwright session, progress store, study store, and automator.
 */
export async function createApp(options: CreateAppOptions = {}): Promise<AppContext> {
  const store = new ProgressStore(options.progressFilePath);
  await store.load();
  const studyStore = new StudyStore(options.studyFilePath);
  await studyStore.load();

  let automatorRef: NetAcadAutomator | null = null;
  const session = new BrowserSession({
    profileDir: options.profileDir,
    headless: options.headless,
    allowLocalhost: options.allowLocalhost,
    onLog: (level, message) => {
      automatorRef?.log(level, message);
    },
    onStateChange: () => {
      automatorRef?.emitState();
    },
  });

  const automator = new NetAcadAutomator(session, store, studyStore);
  automatorRef = automator;

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const publicDir = options.publicDir ?? path.resolve(__dirname, '..', 'public');
  app.use(express.static(publicDir));

  const handleError = (res: Response, error: unknown, statusCode = 400) => {
    const message = error instanceof Error ? error.message : String(error);
    res.status(statusCode).json({ error: message });
  };

  // Status & config
  app.get('/api/status', async (_req: Request, res: Response) => {
    try {
      const status = await automator.refreshStatus();
      res.json({
        ...status,
        logs: automator.getLogs(),
      });
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.post('/api/config', (req: Request, res: Response) => {
    try {
      const patch = (req.body ?? {}) as Partial<AutomationConfig>;
      const updated = automator.updateConfig(patch);
      res.json({ config: updated });
    } catch (error) {
      handleError(res, error);
    }
  });

  // Browser control
  app.get('/api/browser/info', (_req: Request, res: Response) => {
    const defaultProfileDir = session.getDefaultProfileDir();
    const defaultCdpUrl = 'http://127.0.0.1:9222';
    const cdpLaunchCommand = `& "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 --user-data-dir="${defaultProfileDir}" "https://www.netacad.com"`;
    res.json({
      defaultProfileDir,
      defaultCdpUrl,
      cdpLaunchCommand,
    });
  });

  app.post('/api/browser/launch', async (req: Request, res: Response) => {
    try {
      const startUrl =
        typeof req.body?.url === 'string' && req.body.url.trim()
          ? req.body.url.trim()
          : 'https://www.netacad.com';
      const rawMode = req.body?.mode;
      const mode: BrowserLaunchMode =
        rawMode === 'chrome_cdp' || rawMode === 'chrome_custom_dir'
          ? rawMode
          : 'chrome_dedicated';
      const launchConfig: Partial<BrowserLaunchConfig> = {
        mode,
        userDataDir: typeof req.body?.userDataDir === 'string' ? req.body.userDataDir : undefined,
        profileDirectory:
          typeof req.body?.profileDirectory === 'string' ? req.body.profileDirectory : undefined,
        cdpUrl: typeof req.body?.cdpUrl === 'string' ? req.body.cdpUrl : undefined,
      };
      await session.launch(startUrl, launchConfig);
      const status = await automator.refreshStatus();
      res.json(status);
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.post('/api/browser/close', async (_req: Request, res: Response) => {
    try {
      automator.stop();
      await session.close();
      res.json(automator.getStatus());
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.post('/api/browser/navigate', async (req: Request, res: Response) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
      if (!url) {
        res.status(400).json({ error: 'Missing url parameter.' });
        return;
      }
      await session.navigate(url);
      automator.log('action', `Navigated to ${url}`);
      const status = await automator.refreshStatus();
      res.json(status);
    } catch (error) {
      handleError(res, error);
    }
  });

  app.get('/api/browser/screenshot', async (_req: Request, res: Response) => {
    try {
      const png = await session.screenshotPng();
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.send(png);
    } catch (error) {
      handleError(res, error);
    }
  });

  // Courses & outline
  app.get('/api/courses', async (_req: Request, res: Response) => {
    try {
      const page = session.getPage();
      const courses = await listCourses(page);
      automator.log('info', `Scanned ${courses.length} course(s) from page.`);
      res.json({ courses });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/courses/open', async (req: Request, res: Response) => {
    try {
      const page = session.getPage();
      const url = typeof req.body?.url === 'string' ? req.body.url : null;
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
      if (url && !session.isAllowedNavigationUrl(url)) {
        res.status(400).json({ error: `Disallowed course URL: ${url}` });
        return;
      }
      const opened = await openCourse(page, { url, title });
      if (!opened) {
        res.status(404).json({ error: 'Could not find or open the requested course.' });
        return;
      }
      automator.log('action', `Opened course: ${title || url}`);
      const status = await automator.refreshStatus();
      res.json(status);
    } catch (error) {
      handleError(res, error);
    }
  });

  app.get('/api/outline', async (req: Request, res: Response) => {
    try {
      const expand = req.query.expand !== 'false';
      const outline = await automator.scanOutline(expand);
      automator.log(
        'info',
        `Scanned outline for "${outline.courseTitle}": ${outline.completedTopics}/${outline.totalTopics} topics (${outline.computedPercent}%).`,
      );
      res.json({ outline });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/outline/navigate', async (req: Request, res: Response) => {
    try {
      const page = session.getPage();
      const id = typeof req.body?.id === 'string' ? req.body.id : '';
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
      if (!id && !title) {
        res.status(400).json({ error: 'Missing outline item id or title.' });
        return;
      }
      const ok = await navigateToOutlineItem(page, id, title);
      if (!ok) {
        res.status(404).json({ error: 'Outline item not found on page.' });
        return;
      }
      automator.log('action', `Navigated to topic: ${title || id}`);
      const status = await automator.refreshStatus();
      res.json(status);
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/outline/next-reading', async (_req: Request, res: Response) => {
    try {
      const item = await automator.jumpToNextReadingTopic();
      res.json({ item, status: automator.getStatus() });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/outline/next-assessment', async (_req: Request, res: Response) => {
    try {
      const item = await automator.jumpToNextAssessment();
      res.json({ item, status: automator.getStatus() });
    } catch (error) {
      handleError(res, error);
    }
  });

  // Page inspection & automation
  app.get('/api/page/inspect', async (_req: Request, res: Response) => {
    try {
      const inspection = await automator.inspectPage();
      res.json({ inspection });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/automate/sweep', async (req: Request, res: Response) => {
    try {
      const override = (req.body ?? {}) as Partial<AutomationConfig>;
      const result = await automator.sweepCurrentPage(override);
      res.json({ result });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/automate/start', (req: Request, res: Response) => {
    try {
      const override = (req.body ?? {}) as Partial<AutomationConfig>;
      automator.startCourseRun(override);
      res.json(automator.getStatus());
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/automate/pause', (_req: Request, res: Response) => {
    automator.pause();
    res.json(automator.getStatus());
  });

  app.post('/api/automate/resume', (_req: Request, res: Response) => {
    automator.resume();
    res.json(automator.getStatus());
  });

  app.post('/api/automate/advance-resume', async (_req: Request, res: Response) => {
    try {
      const advanced = await automator.advanceAndResume();
      res.json({ advanced, status: automator.getStatus() });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/automate/stop', (_req: Request, res: Response) => {
    automator.stop();
    res.json(automator.getStatus());
  });

  app.post('/api/logs/clear', (_req: Request, res: Response) => {
    automator.clearLogs();
    res.json({ ok: true });
  });

  // Server-Sent Events stream
  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('status', automator.getStatus());

    const onState = (payload: unknown) => sendEvent('status', payload);
    const onLog = (entry: unknown) => sendEvent('log', entry);
    const onProgress = (snapshot: unknown) => sendEvent('progress', snapshot);
    const onStudy = (note: unknown) => sendEvent('study', note);

    automator.on('state', onState);
    automator.on('log', onLog);
    automator.on('progress', onProgress);
    automator.on('study', onStudy);

    const keepalive = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 20000);

    req.on('close', () => {
      clearInterval(keepalive);
      automator.off('state', onState);
      automator.off('log', onLog);
      automator.off('progress', onProgress);
      automator.off('study', onStudy);
    });
  });

  // History & exports
  app.get('/api/history', async (_req: Request, res: Response) => {
    try {
      await store.load();
      res.json({ snapshots: store.getSnapshots() });
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.get('/api/export/markdown', async (_req: Request, res: Response) => {
    try {
      await store.load();
      const markdown = store.exportMarkdown(automator.getLastOutline());
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="netacad-progress.md"');
      res.send(markdown);
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.get('/api/export/json', async (_req: Request, res: Response) => {
    try {
      await store.load();
      const json = store.exportJson(automator.getLastOutline());
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="netacad-progress.json"');
      res.send(json);
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  // Study notes & flashcards
  app.get('/api/study/notes', async (_req: Request, res: Response) => {
    try {
      await studyStore.load();
      res.json({
        summary: studyStore.getSummary(),
        notes: studyStore.getNotes(),
      });
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.post('/api/study/capture', async (_req: Request, res: Response) => {
    try {
      const note = await automator.captureCurrentStudyNotes();
      res.json({
        note,
        summary: studyStore.getSummary(),
        notes: studyStore.getNotes(),
      });
    } catch (error) {
      handleError(res, error);
    }
  });

  app.post('/api/study/clear', async (_req: Request, res: Response) => {
    try {
      await studyStore.clear();
      automator.log('info', 'Cleared captured study notes.');
      automator.emitState();
      res.json({ ok: true, summary: studyStore.getSummary(), notes: [] });
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.get('/api/export/study-guide', async (_req: Request, res: Response) => {
    try {
      await studyStore.load();
      const title = automator.getLastOutline()?.courseTitle || 'Cisco NetAcad Study Guide';
      const markdown = studyStore.exportStudyGuideMarkdown(title);
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="netacad-study-guide.md"');
      res.send(markdown);
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  app.get('/api/export/flashcards', async (_req: Request, res: Response) => {
    try {
      await studyStore.load();
      const csv = studyStore.exportFlashcardsCsv();
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="netacad-flashcards.csv"');
      res.send(csv);
    } catch (error) {
      handleError(res, error, 500);
    }
  });

  const closeAll = async () => {
    automator.stop();
    await session.close();
  };

  return { app, session, store, studyStore, automator, closeAll };
}

async function main() {
  const port = Number(process.env.PORT) || 3847;
  const host = '127.0.0.1';
  const ctx = await createApp();

  const server = ctx.app.listen(port, host, () => {
    console.log(`NetAcad Progress Automator listening at http://${host}:${port}`);
  });

  const shutdown = async () => {
    console.log('\nShutting down NetAcad Progress Automator...');
    await ctx.closeAll();
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryPoint) {
  void main();
}
