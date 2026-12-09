import fs from 'node:fs/promises';
import path from 'node:path';
import type { CourseOutline, ProgressSnapshot } from '../types.js';

/**
 * Persists NetAcad progress snapshots to disk and exports Markdown/JSON reports.
 */
export class ProgressStore {
  private readonly filePath: string;
  private snapshots: ProgressSnapshot[] = [];
  private loaded = false;

  constructor(filePath = path.resolve(process.cwd(), 'data', 'progress.json')) {
    this.filePath = filePath;
  }

  /** Load persisted snapshots from disk if present. */
  async load(): Promise<ProgressSnapshot[]> {
    if (this.loaded) {
      return [...this.snapshots];
    }

    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.snapshots = parsed.filter(
          (item): item is ProgressSnapshot =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as ProgressSnapshot).id === 'string' &&
            typeof (item as ProgressSnapshot).courseTitle === 'string',
        );
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') {
        throw error;
      }
      this.snapshots = [];
    }

    this.loaded = true;
    return [...this.snapshots];
  }

  /** Append a progress snapshot and persist it atomically. */
  async addSnapshot(snapshot: ProgressSnapshot): Promise<ProgressSnapshot> {
    await this.load();
    this.snapshots.push(snapshot);
    if (this.snapshots.length > 500) {
      this.snapshots = this.snapshots.slice(-500);
    }
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(this.snapshots, null, 2), 'utf8');
    return snapshot;
  }

  /** Return all stored snapshots (newest last). */
  getSnapshots(): ProgressSnapshot[] {
    return [...this.snapshots];
  }

  /** Return the most recent snapshot or null if none exist. */
  getLatestSnapshot(): ProgressSnapshot | null {
    return this.snapshots.length > 0 ? this.snapshots[this.snapshots.length - 1] : null;
  }

  /** Export a Markdown progress report covering the active outline and snapshot history. */
  exportMarkdown(outline?: CourseOutline | null): string {
    const latest = this.getLatestSnapshot();
    const courseTitle = outline?.courseTitle || latest?.courseTitle || 'Cisco NetAcad Course';
    const capturedAt = outline?.capturedAt || latest?.capturedAt || new Date().toISOString();
    const lines: string[] = [];

    lines.push(`# NetAcad Progress Report: ${courseTitle}`);
    lines.push('');
    lines.push(`- **Generated**: ${capturedAt}`);
    if (outline?.url || latest?.url) {
      lines.push(`- **URL**: ${outline?.url || latest?.url}`);
    }

    if (outline) {
      const topicItems = outline.items.filter((item) => item.type === 'topic');
      const readingItems = topicItems.filter((item) => !item.isAssessment);
      const completedReading = readingItems.filter((item) => item.completed).length;
      const remainingReading = readingItems.length - completedReading;
      const manualAssessments = topicItems.filter((item) => item.isAssessment);

      lines.push(`- **Computed Completion**: ${outline.computedPercent}% (${outline.completedTopics}/${outline.totalTopics} topics)`);
      if (outline.reportedPercent !== null) {
        lines.push(`- **Reported Page/Course %**: ${outline.reportedPercent}%`);
      }
      lines.push(`- **Reading Topics**: ${completedReading} completed, ${remainingReading} remaining`);
      lines.push(`- **Manual Quizzes / Labs**: ${manualAssessments.length}`);
      lines.push('');
      lines.push('## Course Outline Checklist');
      lines.push('');

      for (const item of outline.items) {
        if (item.type === 'module') {
          lines.push(`### ${item.title}`);
        } else {
          const mark = item.completed ? 'x' : ' ';
          const tags: string[] = [];
          if (item.isAssessment) tags.push('Manual Quiz/Lab');
          if (item.active) tags.push('Current');
          const suffix = tags.length > 0 ? ` _(${tags.join(', ')})_` : '';
          lines.push(`- [${mark}] ${item.title}${suffix}`);
        }
      }
      lines.push('');
    } else if (latest) {
      lines.push(`- **Computed Completion**: ${latest.computedPercent}% (${latest.completedTopics}/${latest.totalTopics} topics)`);
      if (latest.reportedPercent !== null) {
        lines.push(`- **Reported %**: ${latest.reportedPercent}%`);
      }
      lines.push('');
    } else {
      lines.push('- No course outline or snapshots captured yet.');
      lines.push('');
    }

    const recent = this.snapshots.slice(-20).reverse();
    lines.push('## Recent Progress History');
    lines.push('');
    if (recent.length === 0) {
      lines.push('_No snapshots recorded yet._');
    } else {
      lines.push('| Timestamp | Course | Completed | Computed % | Reported % |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const snap of recent) {
        const rep = snap.reportedPercent !== null ? `${snap.reportedPercent}%` : '—';
        const safeCourse = snap.courseTitle.replace(/\|/g, '\\|');
        lines.push(
          `| ${snap.capturedAt} | ${safeCourse} | ${snap.completedTopics}/${snap.totalTopics} | ${snap.computedPercent}% | ${rep} |`,
        );
      }
    }
    lines.push('');

    return lines.join('\n');
  }

  /** Export JSON report including optional active outline and all snapshots. */
  exportJson(outline?: CourseOutline | null): string {
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        activeOutline: outline ?? null,
        snapshots: this.snapshots,
      },
      null,
      2,
    );
  }
}
