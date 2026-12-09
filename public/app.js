const $ = (id) => document.getElementById(id);

const state = {
  status: null,
  courses: [],
  outlineFilter: 'all',
  studyNotes: [],
};

async function api(path, method = 'GET', body = undefined) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function appendLog(entry) {
  const container = $('log-stream');
  const row = document.createElement('div');
  row.className = 'log-line';

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date(entry.timestamp).toLocaleTimeString();

  const lvl = document.createElement('span');
  lvl.className = `log-level lvl-${entry.level || 'info'}`;
  lvl.textContent = entry.level || 'info';

  const msg = document.createElement('span');
  msg.textContent = entry.message;

  row.append(time, lvl, msg);
  container.appendChild(row);
  container.scrollTop = container.scrollHeight;
}

function readConfigFromForm() {
  return {
    accordions: $('cfg-accordions').checked,
    tabs: $('cfg-tabs').checked,
    flipcards: $('cfg-flipcards').checked,
    carousels: $('cfg-carousels').checked,
    hotgraphics: $('cfg-hotgraphics').checked,
    transcripts: $('cfg-transcripts').checked,
    smoothScroll: $('cfg-smoothScroll').checked,
    captureStudyNotes: $('cfg-captureStudyNotes').checked,
    stepDelayMs: Number($('cfg-stepDelayMs').value) || 350,
    maxPagesPerRun: Number($('cfg-maxPagesPerRun').value) || 25,
    onAssessment: $('cfg-onAssessment').value,
  };
}

function applyConfigToForm(cfg) {
  if (!cfg) return;
  $('cfg-accordions').checked = Boolean(cfg.accordions);
  $('cfg-tabs').checked = Boolean(cfg.tabs);
  $('cfg-flipcards').checked = Boolean(cfg.flipcards);
  $('cfg-carousels').checked = Boolean(cfg.carousels);
  $('cfg-hotgraphics').checked = Boolean(cfg.hotgraphics);
  $('cfg-transcripts').checked = cfg.transcripts !== false;
  $('cfg-smoothScroll').checked = Boolean(cfg.smoothScroll);
  $('cfg-captureStudyNotes').checked = cfg.captureStudyNotes !== false;
  $('cfg-stepDelayMs').value = String(cfg.stepDelayMs ?? 350);
  $('cfg-maxPagesPerRun').value = String(cfg.maxPagesPerRun ?? 25);
  $('cfg-onAssessment').value = cfg.onAssessment === 'skip' ? 'skip' : 'pause';
}

function updateChromeModeUi() {
  const mode = $('browser-mode').value;
  $('chrome-cdp-fields').classList.toggle('hidden', mode !== 'chrome_cdp');
  $('chrome-custom-fields').classList.toggle('hidden', mode !== 'chrome_custom_dir');

  const note = $('chrome-mode-note');
  if (mode === 'chrome_cdp') {
    note.textContent =
      'Connects to an already-running Google Chrome instance started with --remote-debugging-port=9222 and a custom --user-data-dir. Closing disconnects without closing your Chrome window.';
    $('btn-launch').textContent = 'Connect Chrome';
  } else if (mode === 'chrome_custom_dir') {
    note.textContent =
      'Launches Google Chrome with a custom profile directory path you specify below.';
    $('btn-launch').textContent = 'Launch Chrome';
  } else {
    note.textContent =
      'Launches Google Chrome with a dedicated persistent profile (.chrome-profile). Sign into your Cisco/Google account once and it stays saved without conflicting with open Chrome windows.';
    $('btn-launch').textContent = 'Launch Chrome';
  }
}

function readChromeLaunchConfig() {
  const mode = $('browser-mode').value;
  return {
    mode,
    cdpUrl: $('input-cdp-url').value.trim() || undefined,
    userDataDir: $('input-user-data-dir').value.trim() || undefined,
    profileDirectory: $('input-profile-dir').value.trim() || undefined,
  };
}

function setPill(el, text, tone) {
  el.textContent = text;
  el.className = `pill pill-${tone}`;
}

function renderStatus(status) {
  state.status = status;

  const bTone =
    status.browserState === 'open' ? 'ok' : status.browserState === 'error' ? 'err' : 'muted';
  setPill(
    $('pill-browser'),
    `Browser: ${status.browserState}${status.browserChannel ? ` (${status.browserChannel})` : ''}`,
    bTone,
  );

  const aTone =
    status.authState === 'logged_in'
      ? 'ok'
      : status.authState === 'logged_out' || status.authState === 'captcha'
        ? 'warn'
        : 'muted';
  setPill($('pill-auth'), `Auth: ${status.authState}`, aTone);

  const rTone =
    status.runnerStatus === 'running' || status.runnerStatus === 'completed'
      ? 'ok'
      : status.runnerStatus.startsWith('paused')
        ? 'warn'
        : status.runnerStatus === 'error'
          ? 'err'
          : 'muted';
  setPill($('pill-runner'), `Runner: ${status.runnerStatus}`, rTone);

  if (status.currentUrl && document.activeElement !== $('input-nav-url')) {
    $('input-nav-url').value = status.currentUrl;
  }

  // Guard / pause banner
  const banner = $('guard-banner');
  const isPaused =
    status.runnerStatus === 'paused_auth' ||
    status.runnerStatus === 'paused_assessment' ||
    status.runnerStatus === 'paused_user' ||
    (status.guard && status.guard.kind !== 'none');

  if (isPaused) {
    banner.classList.remove('hidden');
    $('btn-banner-advance').classList.toggle('hidden', status.runnerStatus !== 'paused_assessment');
    $('guard-title').textContent =
      status.guard?.kind === 'assessment'
        ? 'Paused at Quiz / Exam / Lab'
        : status.guard?.kind === 'captcha'
          ? 'Human Verification Required'
          : status.guard?.kind === 'auth'
            ? 'Manual Login Required'
            : 'Automation Paused';
    $('guard-reason').textContent =
      status.guard?.reason || 'Paused by user. Complete any manual action in Chrome, then click Resume.';
  } else {
    banner.classList.add('hidden');
    $('btn-banner-advance').classList.add('hidden');
  }

  // Outline, inspection, and study summary
  if (status.lastOutline) {
    renderOutline(status.lastOutline);
  }
  if (status.lastInspection) {
    renderInspection(status.lastInspection);
  }
  if (status.studySummary) {
    renderStudySummary(status.studySummary);
  }

  const open = status.browserState === 'open';
  const running = status.runnerStatus === 'running';
  $('btn-launch').disabled = open;
  $('btn-close-browser').disabled = !open;
  $('btn-scan-courses').disabled = !open;
  $('btn-scan-outline').disabled = !open;
  $('btn-next-reading').disabled = !open;
  $('btn-next-assessment').disabled = !open;
  $('btn-inspect').disabled = !open;
  $('btn-capture-notes').disabled = !open;
  $('btn-sweep').disabled = !open || running;
  $('btn-start').disabled = !open || running;
  $('btn-pause').disabled = !running;
  $('btn-resume').disabled = !status.runnerStatus.startsWith('paused');
  $('btn-stop').disabled = status.runnerStatus === 'idle' || status.runnerStatus === 'completed';
}

function renderCourses(courses) {
  state.courses = courses;
  const list = $('courses-list');
  list.textContent = '';

  if (!courses || courses.length === 0) {
    list.className = 'list-box empty-state';
    list.textContent = 'No course cards detected on the current page. Navigate to NetAcad My Learning and scan again.';
    return;
  }

  list.className = 'list-box';
  for (const course of courses) {
    const row = document.createElement('div');
    row.className = 'course-row';

    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = course.title;
    const sub = document.createElement('div');
    sub.style.fontSize = '0.78rem';
    sub.style.color = '#94a3b8';
    sub.textContent =
      course.progressPercent !== null ? `Progress: ${course.progressPercent}%` : 'Progress: —';
    info.append(title, sub);

    const btn = document.createElement('button');
    btn.className = 'btn btn-primary btn-sm';
    btn.textContent = 'Open';
    btn.onclick = async () => {
      try {
        const next = await api('/api/courses/open', 'POST', {
          url: course.url,
          title: course.title,
        });
        renderStatus(next);
      } catch (err) {
        appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
      }
    };

    row.append(info, btn);
    list.appendChild(row);
  }
}

function renderOutline(outline) {
  $('active-course-title').textContent = outline.courseTitle || 'Cisco NetAcad Course';
  $('active-course-pct').textContent = `${outline.computedPercent}%`;
  $('active-progress-bar').style.width = `${outline.computedPercent}%`;

  const readingPct = outline.readingPercent ?? 0;
  $('reading-progress-pct').textContent = `${readingPct}%`;
  $('reading-progress-bar').style.width = `${readingPct}%`;

  $('stat-completed').textContent = `Completed: ${outline.completedTopics}/${outline.totalTopics}`;
  $('stat-reading').textContent = `Reading: ${outline.completedReadingTopics ?? 0}/${outline.readingTopics ?? 0}`;
  $('stat-assessments').textContent = `Quizzes/Labs: ${outline.completedAssessmentTopics ?? 0}/${outline.assessmentTopics ?? 0}`;
  $('stat-reported').textContent =
    outline.reportedPercent !== null ? `Reported: ${outline.reportedPercent}%` : 'Reported: —';

  const list = $('outline-list');
  list.textContent = '';

  const filter = state.outlineFilter || 'all';
  const filteredItems = (outline.items || []).filter((item) => {
    if (item.type === 'module') return filter === 'all';
    if (filter === 'reading') return !item.completed && !item.isAssessment;
    if (filter === 'assessments') return item.isAssessment;
    if (filter === 'completed') return item.completed;
    return true;
  });

  if (filteredItems.length === 0) {
    list.className = 'list-box tall empty-state';
    list.textContent =
      outline.items && outline.items.length > 0
        ? 'No topics match the selected filter.'
        : 'No outline items found on this page yet. Open a NetAcad course player first.';
    return;
  }

  list.className = 'list-box tall';
  for (const item of filteredItems) {
    if (item.type === 'module') {
      const mod = document.createElement('div');
      mod.className = 'outline-module';
      mod.textContent = item.title;
      list.appendChild(mod);
      continue;
    }

    const row = document.createElement('div');
    row.className = `outline-row${item.active ? ' active' : ''}`;

    const left = document.createElement('div');
    left.style.display = 'flex';
    left.style.alignItems = 'center';
    left.style.gap = '8px';

    const check = document.createElement('span');
    check.className = `tag${item.completed ? ' tag-done' : ''}`;
    check.textContent = item.completed ? 'Done' : 'Todo';

    const title = document.createElement('span');
    title.textContent = item.title;

    left.append(check, title);

    if (item.isAssessment) {
      const quizTag = document.createElement('span');
      quizTag.className = 'tag tag-quiz';
      quizTag.textContent = 'Manual Quiz/Lab';
      left.appendChild(quizTag);
    }

    const goBtn = document.createElement('button');
    goBtn.className = 'btn btn-ghost btn-sm';
    goBtn.textContent = 'Open';
    goBtn.onclick = async () => {
      try {
        const next = await api('/api/outline/navigate', 'POST', {
          id: item.id,
          title: item.title,
        });
        renderStatus(next);
      } catch (err) {
        appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
      }
    };

    row.append(left, goBtn);
    list.appendChild(row);
  }
}

function renderInspection(ins) {
  const w = ins.widgets;
  const chips = [
    `Accordions: ${w.accordions.collapsed}/${w.accordions.total} collapsed`,
    `Tabs: ${w.tabs.unselected}/${w.tabs.total} unselected`,
    `Flipcards: ${w.flipcards.unflipped}/${w.flipcards.total} unflipped`,
    `Carousels: ${w.carousels.total}`,
    `Hotgraphics: ${w.hotgraphics.total}`,
    `Transcripts: ${w.transcripts?.collapsed ?? 0}/${w.transcripts?.total ?? 0}`,
    `Media: ${w.media.total}`,
  ];
  const container = $('inspector-widgets');
  container.textContent = '';
  for (const label of chips) {
    const span = document.createElement('span');
    span.className = 'chip';
    span.textContent = label;
    container.appendChild(span);
  }

  const lines = [
    `Title: ${ins.title}`,
    `Headings: ${ins.headings.join(' | ') || '—'}`,
    `Resources (.pka/.pkt/.pdf): ${ins.resources.length}`,
  ];
  $('inspector-meta').textContent = lines.join('\n');
}

function renderStudySummary(summary) {
  const container = $('study-summary');
  container.textContent = '';
  const chips = [
    `Lessons Captured: ${summary.noteCount}`,
    `Flashcards: ${summary.flashcardCount}`,
    `Tables: ${summary.tableCount}`,
    `Resources: ${summary.resourceCount}`,
  ];
  for (const text of chips) {
    const span = document.createElement('span');
    span.className = 'chip';
    span.textContent = text;
    container.appendChild(span);
  }
}

function renderStudyNotes(payload) {
  if (payload.summary) {
    renderStudySummary(payload.summary);
  }
  const notes = payload.notes || [];
  state.studyNotes = notes;
  const list = $('study-preview');
  list.textContent = '';

  if (notes.length === 0) {
    list.className = 'list-box empty-state';
    list.textContent =
      'Sweep a reading page or click Capture Page to extract headings, flashcards, addressing tables, and downloadable labs.';
    return;
  }

  list.className = 'list-box';
  const recent = notes.slice(-8).reverse();
  for (const note of recent) {
    if (note.flashcards && note.flashcards.length > 0) {
      for (const card of note.flashcards.slice(0, 4)) {
        const row = document.createElement('div');
        row.className = 'study-card-row';

        const front = document.createElement('div');
        front.className = 'study-front';
        front.textContent = `Q: ${card.front}`;

        const back = document.createElement('div');
        back.className = 'study-back';
        back.textContent = `A: ${card.back}`;

        const meta = document.createElement('div');
        meta.className = 'study-meta';
        meta.textContent = `${note.title} • ${card.source}`;

        row.append(front, back, meta);
        list.appendChild(row);
      }
    } else {
      const row = document.createElement('div');
      row.className = 'study-card-row';

      const title = document.createElement('div');
      title.className = 'study-front';
      title.textContent = note.title;

      const meta = document.createElement('div');
      meta.className = 'study-meta';
      meta.textContent = `${note.headings.length} headings • ${note.tables.length} tables • ${note.resources.length} resources`;

      row.append(title, meta);
      list.appendChild(row);
    }
  }
}

function refreshScreenshot() {
  if (!state.status || state.status.browserState !== 'open') return;
  const img = $('preview-img');
  img.src = `/api/browser/screenshot?t=${Date.now()}`;
  img.onload = () => {
    img.classList.remove('hidden');
    $('preview-placeholder').classList.add('hidden');
  };
  img.onerror = () => {
    img.classList.add('hidden');
    $('preview-placeholder').classList.remove('hidden');
  };
}

function bindEvents() {
  $('browser-mode').addEventListener('change', updateChromeModeUi);

  $('btn-copy-cdp').onclick = async () => {
    const cmd = $('input-cdp-command').value;
    if (!cmd) return;
    try {
      await navigator.clipboard.writeText(cmd);
      appendLog({ timestamp: new Date().toISOString(), level: 'info', message: 'Copied Chrome CDP launch command to clipboard.' });
    } catch {
      $('input-cdp-command').select();
    }
  };

  $('btn-launch').onclick = async () => {
    try {
      const next = await api('/api/browser/launch', 'POST', readChromeLaunchConfig());
      renderStatus(next);
      refreshScreenshot();
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-close-browser').onclick = async () => {
    const next = await api('/api/browser/close', 'POST');
    renderStatus(next);
  };

  $('btn-refresh').onclick = async () => {
    const status = await api('/api/status');
    renderStatus(status);
    refreshScreenshot();
  };

  $('btn-nav-go').onclick = async () => {
    const url = $('input-nav-url').value.trim();
    if (!url) return;
    try {
      const next = await api('/api/browser/navigate', 'POST', { url });
      renderStatus(next);
      refreshScreenshot();
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-scan-courses').onclick = async () => {
    try {
      const data = await api('/api/courses');
      renderCourses(data.courses);
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-scan-outline').onclick = async () => {
    try {
      const data = await api('/api/outline');
      renderOutline(data.outline);
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-inspect').onclick = async () => {
    try {
      const data = await api('/api/page/inspect');
      renderInspection(data.inspection);
      refreshScreenshot();
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-sweep').onclick = async () => {
    try {
      await api('/api/config', 'POST', readConfigFromForm());
      await api('/api/automate/sweep', 'POST', readConfigFromForm());
      refreshScreenshot();
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-start').onclick = async () => {
    try {
      const cfg = readConfigFromForm();
      await api('/api/config', 'POST', cfg);
      const next = await api('/api/automate/start', 'POST', cfg);
      renderStatus(next);
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-pause').onclick = async () => renderStatus(await api('/api/automate/pause', 'POST'));
  $('btn-resume').onclick = async () => renderStatus(await api('/api/automate/resume', 'POST'));
  $('btn-stop').onclick = async () => renderStatus(await api('/api/automate/stop', 'POST'));
  $('btn-banner-advance').onclick = async () => {
    const data = await api('/api/automate/advance-resume', 'POST');
    if (data.status) renderStatus(data.status);
  };
  $('btn-banner-resume').onclick = async () => renderStatus(await api('/api/automate/resume', 'POST'));
  $('btn-banner-stop').onclick = async () => renderStatus(await api('/api/automate/stop', 'POST'));
  $('btn-refresh-screenshot').onclick = refreshScreenshot;

  $('btn-next-reading').onclick = async () => {
    try {
      const data = await api('/api/outline/next-reading', 'POST');
      if (data.status) renderStatus(data.status);
      refreshScreenshot();
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-next-assessment').onclick = async () => {
    try {
      const data = await api('/api/outline/next-assessment', 'POST');
      if (data.status) renderStatus(data.status);
      refreshScreenshot();
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('outline-filters').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.filter-btn');
    if (!btn) return;
    state.outlineFilter = btn.dataset.filter || 'all';
    document.querySelectorAll('#outline-filters .filter-btn').forEach((el) => {
      el.classList.toggle('active', el === btn);
    });
    if (state.status?.lastOutline) {
      renderOutline(state.status.lastOutline);
    }
  });

  $('btn-capture-notes').onclick = async () => {
    try {
      const data = await api('/api/study/capture', 'POST');
      renderStudyNotes(data);
    } catch (err) {
      appendLog({ timestamp: new Date().toISOString(), level: 'error', message: err.message });
    }
  };

  $('btn-clear-notes').onclick = async () => {
    const data = await api('/api/study/clear', 'POST');
    renderStudyNotes(data);
  };

  $('btn-clear-logs').onclick = async () => {
    await api('/api/logs/clear', 'POST');
    $('log-stream').textContent = '';
  };

  $('config-form').addEventListener('change', async () => {
    try {
      await api('/api/config', 'POST', readConfigFromForm());
    } catch {
      // Ignore transient config save error.
    }
  });
}

async function init() {
  bindEvents();
  updateChromeModeUi();
  try {
    const info = await api('/api/browser/info');
    if (info.defaultCdpUrl) $('input-cdp-url').value = info.defaultCdpUrl;
    if (info.cdpLaunchCommand) $('input-cdp-command').value = info.cdpLaunchCommand;
  } catch {
    // Ignore info fetch failure during startup.
  }
  const initial = await api('/api/status');
  applyConfigToForm(initial.config);
  renderStatus(initial);
  for (const entry of initial.logs || []) {
    appendLog(entry);
  }
  try {
    renderStudyNotes(await api('/api/study/notes'));
  } catch {
    // Ignore initial study notes fetch failure.
  }
  refreshScreenshot();

  const events = new EventSource('/api/events');
  events.addEventListener('status', (ev) => {
    renderStatus(JSON.parse(ev.data));
  });
  events.addEventListener('log', (ev) => {
    appendLog(JSON.parse(ev.data));
  });
  events.addEventListener('progress', () => {
    refreshScreenshot();
  });
  events.addEventListener('study', async () => {
    try {
      renderStudyNotes(await api('/api/study/notes'));
    } catch {
      // Ignore transient refresh failure.
    }
  });
}

void init();
