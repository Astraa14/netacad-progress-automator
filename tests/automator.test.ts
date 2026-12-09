import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NetAcadAutomator } from '../src/browser/automator.js';
import {
  detectGuard,
  getCourseOutline,
  inspectCurrentPage,
} from '../src/browser/netacadScraper.js';
import { BrowserSession } from '../src/browser/session.js';
import { createApp } from '../src/server.js';
import { ProgressStore } from '../src/storage/progressStore.js';
import { StudyStore } from '../src/storage/studyStore.js';

function startMockNetAcadServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const lessonFrameHtml = `<!doctype html>
  <html>
  <body>
    <base-view id="lesson-root"></base-view>
    <div class="scroll-box" id="scroll-box" style="height:120px; overflow-y:auto; border:1px solid #ccc;">
      <div style="height:600px;">Long lesson content for viewport completion tracker.</div>
    </div>
    <script>
      const host = document.getElementById('lesson-root');
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = \`
        <h1>1.2.1 Ethernet Switching Basics</h1>
        <p>Ethernet switches use MAC addresses to forward frames efficiently across a local area network segment.</p>
        <div class="accordion-view">
          <div>
            <button class="accordion__item-btn" id="acc-1" aria-expanded="false" aria-controls="acc-1-body">Frame Forwarding</button>
            <div class="accordion__item-body" id="acc-1-body">Switches forward frames based on the destination MAC address table.</div>
          </div>
          <div>
            <button class="accordion__item-btn" id="acc-2" aria-expanded="false" aria-controls="acc-2-body">MAC Learning</button>
            <div class="accordion__item-body" id="acc-2-body">Switches learn source MAC addresses from incoming frames.</div>
          </div>
        </div>
        <div class="tabs-view" role="tablist">
          <button role="tab" class="tabs-nav__item-btn is-selected" aria-selected="true" id="tab-1">Tab 1</button>
          <button role="tab" class="tabs-nav__item-btn" aria-selected="false" id="tab-2">Tab 2</button>
          <button role="tab" class="tabs-nav__item-btn" aria-selected="false" id="tab-3">Tab 3</button>
        </div>
        <div id="tab-2-panel"></div>
        <flipcard-view>
          <button class="flipcard__item" id="flip-1" aria-pressed="false">
            <span class="flipcard__front">ARP</span>
            <span class="flipcard__back">Resolves IPv4 addresses to MAC addresses</span>
          </button>
          <button class="flipcard__item" id="flip-2" aria-pressed="false">
            <span class="flipcard__front">MTU</span>
            <span class="flipcard__back">Maximum Transmission Unit (1500 bytes for Ethernet)</span>
          </button>
        </flipcard-view>
        <dl>
          <dt>VLAN</dt>
          <dd>Virtual Local Area Network</dd>
        </dl>
        <table>
          <caption>Switch Management Addressing</caption>
          <thead>
            <tr><th>Device</th><th>Interface</th><th>IP Address</th></tr>
          </thead>
          <tbody>
            <tr><td>S1</td><td>VLAN 1</td><td>192.168.1.2</td></tr>
          </tbody>
        </table>
        <button id="transcript-btn" aria-expanded="false">Show Transcript</button>
        <narrative-view class="narrative" data-slide-index="0">
          <span id="slide-label">Slide 1 of 3</span>
          <button class="narrative__next-btn" id="carousel-next">Next</button>
        </narrative-view>
        <hotgraphic-view>
          <button class="hotgraphic__pin" id="pin-1">Pin 1</button>
          <div id="hot-modal" style="display:none;">
            <p>Hotgraphic details</p>
            <button class="hotgraphic-popup__close" id="pin-close" aria-label="Close">Close</button>
          </div>
        </hotgraphic-view>
        <a href="/files/topology.pka">Download Lab (.pka)</a>
      \`;

      const bindAcc = (btn) => {
        btn.addEventListener('click', () => btn.setAttribute('aria-expanded', 'true'));
      };
      shadow.querySelectorAll('.accordion__item-btn').forEach(bindAcc);
      shadow.getElementById('transcript-btn').addEventListener('click', (ev) => {
        ev.currentTarget.setAttribute('aria-expanded', 'true');
      });
      shadow.querySelectorAll('[role="tab"]').forEach((tab) => {
        tab.addEventListener('click', () => {
          tab.setAttribute('aria-selected', 'true');
          tab.classList.add('is-selected');
          if (tab.id === 'tab-2' && !shadow.getElementById('acc-nested')) {
            const panel = shadow.getElementById('tab-2-panel');
            panel.innerHTML = '<div class="accordion-view"><button class="accordion__item-btn" id="acc-nested" aria-expanded="false">Nested Detail</button><div class="accordion__item-body">Revealed in tab 2</div></div>';
            bindAcc(shadow.getElementById('acc-nested'));
          }
        });
      });
      shadow.querySelectorAll('.flipcard__item').forEach((card) => {
        card.addEventListener('click', () => {
          card.classList.add('is-flipped');
          card.setAttribute('aria-pressed', 'true');
        });
      });
      let slide = 0;
      const narrative = shadow.querySelector('narrative-view');
      const slideLabel = shadow.getElementById('slide-label');
      const carouselNext = shadow.getElementById('carousel-next');
      carouselNext.addEventListener('click', () => {
        if (slide < 2) {
          slide++;
          narrative.setAttribute('data-slide-index', String(slide));
          slideLabel.textContent = 'Slide ' + (slide + 1) + ' of 3';
          if (slide === 2) carouselNext.disabled = true;
        }
      });

      const modal = shadow.getElementById('hot-modal');
      window.__hotOpened = false;
      window.__hotClosed = false;
      shadow.getElementById('pin-1').addEventListener('click', () => {
        window.__hotOpened = true;
        modal.style.display = 'block';
      });
      shadow.getElementById('pin-close').addEventListener('click', () => {
        window.__hotClosed = true;
        modal.style.display = 'none';
      });
    </script>
  </body>
  </html>`;

  const lessonShellHtml = `<!doctype html>
  <html>
  <head><title>CCNA Switching Course</title></head>
  <body>
    <header><h1 class="course-title">CCNA: Switching, Routing, and Wireless Essentials</h1></header>
    <div role="progressbar" aria-valuenow="33">33%</div>
    <nav class="drawer-outline">
      <ul>
        <li class="outline-item is-complete" data-outline-id="t1" data-complete="true">
          <a href="#t1">1.1 Network Overview</a>
        </li>
        <li class="outline-item is-active" data-outline-id="t2" aria-current="page">
          <a href="#t2">1.2 Ethernet Switching</a>
        </li>
        <li class="outline-item" data-outline-id="t3">
          <a href="/quiz.html">1.3 Module Quiz</a>
        </li>
      </ul>
    </nav>
    <iframe id="lesson-frame" src="/lesson-frame.html"></iframe>
    <a class="next-btn" href="/quiz.html">Next Topic</a>
  </body>
  </html>`;

  const quizHtml = `<!doctype html>
  <html>
  <head><title>Module 1 Quiz</title></head>
  <body>
    <h1>Module 1 Quiz</h1>
    <div class="mcq-component">
      <p>Which address does a switch use to forward frames?</p>
      <label><input type="radio" name="q1" value="a" id="opt-a" /> MAC Address</label>
      <label><input type="radio" name="q1" value="b" id="opt-b" /> IP Address</label>
      <button id="quiz-submit" type="button">Submit</button>
    </div>
    <script>
      window.__quizSubmitClicked = false;
      document.getElementById('quiz-submit').addEventListener('click', () => {
        window.__quizSubmitClicked = true;
      });
    </script>
  </body>
  </html>`;

  const captchaHtml = `<!doctype html>
  <html>
  <head><title>Security Verification</title></head>
  <body>
    <div class="cf-turnstile" data-sitekey="mock-key">Verify you are human</div>
    <button id="dummy-btn" aria-expanded="false">Should never be clicked</button>
  </body>
  </html>`;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url || '/';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (reqUrl.startsWith('/lesson-frame.html')) {
      res.end(lessonFrameHtml);
    } else if (reqUrl.startsWith('/quiz.html')) {
      res.end(quizHtml);
    } else if (reqUrl.startsWith('/captcha.html')) {
      res.end(captchaHtml);
    } else {
      res.end(lessonShellHtml);
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Unexpected server address');
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('NetAcad scraper, Shadow DOM/iframe sweeper, safety guards, store, and HTTP API', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'netacad-test-'));
  const profileDir = path.join(tempDir, 'profile');
  const progressFile = path.join(tempDir, 'progress.json');
  const studyFile = path.join(tempDir, 'study-notes.json');
  const { server: mockServer, baseUrl } = await startMockNetAcadServer();

  const store = new ProgressStore(progressFile);
  await store.load();
  const studyStore = new StudyStore(studyFile);
  await studyStore.load();

  const session = new BrowserSession({
    profileDir,
    headless: true,
    allowLocalhost: true,
  });
  const automator = new NetAcadAutomator(session, store, studyStore);

  try {
    assert.equal(session.isAllowedCdpUrl('http://127.0.0.1:9222'), true);
    assert.equal(session.isAllowedCdpUrl('http://example.com:9222'), false);

    await session.launch(`${baseUrl}/lesson.html`);
    assert.equal(session.getBrowserChannel(), 'Google Chrome');
    const page = session.getPage();

    // 1. Outline parsing (including reading vs assessment counts)
    const outline = await getCourseOutline(page, true);
    assert.equal(outline.totalTopics, 3);
    assert.equal(outline.completedTopics, 1);
    assert.equal(outline.readingTopics, 2);
    assert.equal(outline.completedReadingTopics, 1);
    assert.equal(outline.readingPercent, 50);
    assert.equal(outline.computedPercent, 33);
    assert.equal(outline.reportedPercent, 33);
    assert.equal(outline.assessmentTopics, 1);
    assert.equal(outline.completedAssessmentTopics, 0);
    assert.equal(outline.items[2].isAssessment, true);

    // 2. Deep inspection across iframe + open Shadow DOM
    const inspection = await inspectCurrentPage(page);
    assert.equal(inspection.guard.kind, 'none');
    assert.equal(inspection.widgets.accordions.collapsed, 2);
    assert.equal(inspection.widgets.tabs.unselected, 2);
    assert.equal(inspection.widgets.flipcards.unflipped, 2);
    assert.equal(inspection.widgets.carousels.total, 1);
    assert.equal(inspection.widgets.hotgraphics.total, 1);
    assert.equal(inspection.widgets.transcripts.collapsed, 1);
    assert.equal(inspection.resources.length, 1);

    // 3. 2-pass sweep + transcript toggle + auto study note capture
    const sweep = await automator.sweepCurrentPage({ stepDelayMs: 100 });
    assert.equal(sweep.skippedReason, undefined);
    assert.equal(sweep.accordionsOpened, 3);
    assert.equal(sweep.tabsClicked, 2);
    assert.equal(sweep.flipcardsFlipped, 2);
    assert.equal(sweep.carouselSteps, 2);
    assert.equal(sweep.hotgraphicsOpened, 1);
    assert.equal(sweep.transcriptsOpened, 1);
    assert.ok(sweep.passesRun >= 2);
    assert.equal(sweep.studyNoteCaptured, true);
    assert.ok(sweep.scrollSteps > 0);

    // Verify StudyStore captured flashcards, table, and resource
    const notes = studyStore.getNotes();
    assert.equal(notes.length, 1);
    assert.ok(notes[0].flashcards.length >= 5);
    assert.equal(notes[0].tables.length, 1);
    assert.equal(notes[0].tables[0].headers[0], 'Device');
    const studyMd = studyStore.exportStudyGuideMarkdown(outline.courseTitle);
    assert.ok(studyMd.includes('Switch Management Addressing'));
    assert.ok(studyMd.includes('<details><summary>Show Answer</summary>'));
    const csv = studyStore.exportFlashcardsCsv();
    assert.ok(csv.startsWith('Front,Back,Topic\n'));
    assert.ok(csv.includes('VLAN,Virtual Local Area Network'));

    // Verify DOM mutations inside the iframe + shadowRoot
    const lessonFrame = page.frames().find((f) => f.url().includes('/lesson-frame.html'));
    assert.ok(lessonFrame, 'Expected lesson iframe to be present');
    const domState = await lessonFrame.evaluate(() => {
      const root = document.getElementById('lesson-root').shadowRoot;
      return {
        accExpanded: Array.from(root.querySelectorAll('.accordion__item-btn')).every(
          (b) => b.getAttribute('aria-expanded') === 'true',
        ),
        tabsSelected: Array.from(root.querySelectorAll('[role="tab"]')).every(
          (t) => t.getAttribute('aria-selected') === 'true',
        ),
        cardsFlipped: Array.from(root.querySelectorAll('.flipcard__item')).every((c) =>
          c.classList.contains('is-flipped'),
        ),
        slideIndex: root.querySelector('narrative-view').getAttribute('data-slide-index'),
        hotOpened: window.__hotOpened,
        hotClosed: window.__hotClosed,
        scrollTop: document.getElementById('scroll-box').scrollTop,
      };
    });
    assert.equal(domState.accExpanded, true);
    assert.equal(domState.tabsSelected, true);
    assert.equal(domState.cardsFlipped, true);
    assert.equal(domState.slideIndex, '2');
    assert.equal(domState.hotOpened, true);
    assert.equal(domState.hotClosed, true);
    assert.ok(domState.scrollTop > 0);

    // 4. Quiz guard refuses interaction
    await session.navigate(`${baseUrl}/quiz.html`);
    const quizGuard = await detectGuard(page);
    assert.equal(quizGuard.kind, 'assessment');
    const quizSweep = await automator.sweepCurrentPage({ stepDelayMs: 100 });
    assert.ok(quizSweep.skippedReason, 'Quiz sweep must be skipped');

    const quizUntouched = await page.evaluate(() => ({
      checkedRadios: document.querySelectorAll('input[type="radio"]:checked').length,
      submitted: window.__quizSubmitClicked,
    }));
    assert.equal(quizUntouched.checkedRadios, 0);
    assert.equal(quizUntouched.submitted, false);

    // 5. CAPTCHA guard refuses interaction
    await session.navigate(`${baseUrl}/captcha.html`);
    const captchaGuard = await detectGuard(page);
    assert.equal(captchaGuard.kind, 'captcha');
    const captchaSweep = await automator.sweepCurrentPage({ stepDelayMs: 100 });
    assert.ok(captchaSweep.skippedReason, 'CAPTCHA sweep must be skipped');

    // 6. ProgressStore persistence & exports
    await store.addSnapshot({
      id: 'snap-1',
      capturedAt: new Date().toISOString(),
      courseTitle: outline.courseTitle,
      url: outline.url,
      completedTopics: outline.completedTopics,
      totalTopics: outline.totalTopics,
      computedPercent: outline.computedPercent,
      reportedPercent: outline.reportedPercent,
    });
    const md = store.exportMarkdown(outline);
    assert.ok(md.includes('CCNA: Switching, Routing, and Wireless Essentials'));
    assert.ok(md.includes('Manual Quiz/Lab'));
    const jsonExport = JSON.parse(store.exportJson(outline));
    assert.equal(jsonExport.snapshots.length, 1);

    // 7. Express API routes respond 200 OK
    const ctx = await createApp({
      profileDir: path.join(tempDir, 'api-profile'),
      progressFilePath: progressFile,
      studyFilePath: studyFile,
      headless: true,
      allowLocalhost: true,
    });
    const apiServer = await new Promise<http.Server>((resolve) => {
      const s = ctx.app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = apiServer.address();
      assert.ok(addr && typeof addr !== 'string');
      const apiBase = `http://127.0.0.1:${addr.port}`;

      for (const route of [
        '/',
        '/api/status',
        '/api/browser/info',
        '/api/history',
        '/api/export/markdown',
        '/api/export/json',
        '/api/study/notes',
        '/api/export/study-guide',
        '/api/export/flashcards',
      ]) {
        const res = await fetch(`${apiBase}${route}`);
        assert.equal(res.status, 200, `Expected 200 OK for ${route}`);
        if (route === '/api/browser/info') {
          const info = (await res.json()) as {
            defaultProfileDir?: string;
            defaultCdpUrl?: string;
            cdpLaunchCommand?: string;
          };
          assert.ok(info.defaultProfileDir);
          assert.equal(info.defaultCdpUrl, 'http://127.0.0.1:9222');
          assert.ok(info.cdpLaunchCommand?.includes('--remote-debugging-port=9222'));
        }
        if (route === '/api/study/notes') {
          const body = (await res.json()) as { summary: { noteCount: number } };
          assert.equal(body.summary.noteCount, 1);
        }
      }
    } finally {
      await ctx.closeAll();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  } finally {
    await session.close();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
