# NetAcad Progress Automator

A local Node.js/TypeScript web dashboard and Playwright backend for tracking Cisco NetAcad course `%` progression, automating non-graded lesson reading UI blocks across iframes and open Shadow DOMs using **Google Chrome**, and exporting study guides and flashcards.

## Google Chrome Connection Modes

Modern Google Chrome (136+) enforces a security restriction that blocks remote debugging (`--remote-debugging-port` and Playwright's debugging pipe) on the default `%LOCALAPPDATA%\Google\Chrome\User Data` directory. To work reliably and safely with Google Chrome, the dashboard offers three modes:

1. **Google Chrome — Dedicated Persistent Profile (Recommended, Default)**
   - Launches real Google Chrome (`channel: 'chrome'`) with its own persistent folder (`./.chrome-profile`).
   - Sign into your Cisco NetAcad / Google account once inside that Chrome window and your session stays saved across runs—even while your regular Chrome windows are open.
2. **Attach to Running Chrome via CDP (`http://127.0.0.1:9222`)**
   - Connects to a Google Chrome window you launch manually with `--remote-debugging-port=9222` and a custom `--user-data-dir` (the dashboard shows a one-click copyable PowerShell command).
   - Clicking **Close Browser** disconnects cleanly without closing your Chrome window.
3. **Google Chrome — Custom Profile Directory**
   - Launches Google Chrome pointing at a custom `--user-data-dir` and optional `--profile-directory` (e.g. `Default`, `Profile 1`).

## Key Features

- **Reading vs. Overall Course Progress**: Tracks both your overall topic completion `%` and your non-graded reading completion `%` (`completedReadingTopics / readingTopics`), with outline filters (`All`, `Remaining Reading`, `Quizzes & Labs`, `Completed`) and one-click **Next Reading** / **Next Quiz / Lab** jump buttons.
- **2-Pass Non-Graded Lesson Sweep**: Scrolls each widget into view before clicking, expands accordions, cycles tabs, flips flipcards, steps through narrative carousels (with indicator-dot fallback), opens/closes hotgraphic pins, opens non-quiz **Show Transcript / Read More** panels, runs a second pass for any newly revealed widgets, and smooth-scrolls containers to trigger viewport completion observers.
- **Clean Assessment & Verification Hand-off**: Strictly pauses on login walls, CAPTCHAs, and graded quizzes, knowledge checks, exams, or labs. Once you finish an assessment manually in Chrome, click **Finished — Advance & Resume** in the banner to jump straight to the next reading topic and resume automation.
- **Study Notes & Flashcards Exporter**: Automatically extracts lesson headings, key paragraphs, flashcards (from accordions, flipcards, and definition lists), HTML addressing tables, and `.pka`/`.pkt`/`.pdf` links—exportable as a Markdown Study Guide (`.md`) or Anki/Quizlet-ready CSV (`.csv`).

## Safety & Design Principles

- **Manual Login Only**: No credentials are stored or automated. Sign in manually in Google Chrome.
- **CAPTCHA & Auth Protection**: Immediately pauses (`paused_auth`) whenever a login form, SSO redirect, or CAPTCHA / human-verification gate is detected.
- **No Auto-Answering Quizzes or Exams**: Graded quizzes, knowledge checks, exams, and Packet Tracer/lab activities are never auto-answered or submitted.
- **Local-Only Dashboard**: Express binds strictly to `127.0.0.1` (default port `3847`).

## Quick Start

```powershell
cd C:\Users\Administrator\.gemini\antigravity\scratch\netacad-progress-automator
npm install
npm run dev
```

Then open **http://127.0.0.1:3847** in your browser.

## Scripts

- `npm run dev` — Run the server in TypeScript execution mode via `tsx`
- `npm run typecheck` — Type-check with `tsc --noEmit`
- `npm run build` — Compile TypeScript to `dist/`
- `npm start` — Run compiled `dist/server.js`
- `npm test` — Run the automated integration test suite against a local mock NetAcad course shell
