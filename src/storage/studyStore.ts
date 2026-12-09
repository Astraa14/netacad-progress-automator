import fs from 'node:fs/promises';
import path from 'node:path';
import type { LessonStudyNote, StudySummary } from '../types.js';

function normalizeUrlKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

function escapeCsvCell(value: string): string {
  const cleaned = value.replace(/\r?\n/g, ' ').trim();
  if (cleaned.includes('"') || cleaned.includes(',') || cleaned.includes('\n')) {
    return `"${cleaned.replace(/"/g, '""')}"`;
  }
  return cleaned;
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Persists extracted NetAcad lesson study notes, flashcards, addressing tables,
 * and resource links to disk and exports Markdown Study Guides and Anki-ready CSVs.
 */
export class StudyStore {
  private readonly filePath: string;
  private notes: LessonStudyNote[] = [];
  private loaded = false;

  constructor(filePath = path.resolve(process.cwd(), 'data', 'study-notes.json')) {
    this.filePath = filePath;
  }

  /** Load persisted study notes from disk if present. */
  async load(): Promise<LessonStudyNote[]> {
    if (this.loaded) {
      return [...this.notes];
    }

    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.notes = parsed.filter(
          (item): item is LessonStudyNote =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as LessonStudyNote).id === 'string' &&
            typeof (item as LessonStudyNote).title === 'string',
        );
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') {
        throw error;
      }
      this.notes = [];
    }

    this.loaded = true;
    return [...this.notes];
  }

  private async persist(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(this.notes, null, 2), 'utf8');
  }

  /** Insert or refresh a lesson study note (deduplicating by normalized URL or matching title). */
  async upsertNote(note: LessonStudyNote): Promise<LessonStudyNote> {
    await this.load();
    const incomingKey = normalizeUrlKey(note.url);
    const incomingTitle = note.title.trim().toLowerCase();

    const idx = this.notes.findIndex((existing) => {
      const existingKey = normalizeUrlKey(existing.url);
      if (incomingKey && existingKey === incomingKey) {
        return true;
      }
      return Boolean(incomingTitle) && existing.title.trim().toLowerCase() === incomingTitle && existingKey === incomingKey;
    });

    if (idx >= 0) {
      this.notes[idx] = note;
    } else {
      this.notes.push(note);
      if (this.notes.length > 300) {
        this.notes = this.notes.slice(-300);
      }
    }

    await this.persist();
    return note;
  }

  /** Return all stored study notes. */
  getNotes(): LessonStudyNote[] {
    return [...this.notes];
  }

  /** Compute aggregate counts across all captured notes. */
  getSummary(): StudySummary {
    let flashcardCount = 0;
    let tableCount = 0;
    const resourceHrefs = new Set<string>();

    for (const note of this.notes) {
      flashcardCount += note.flashcards.length;
      tableCount += note.tables.length;
      for (const res of note.resources) {
        resourceHrefs.add(res.href);
      }
    }

    return {
      noteCount: this.notes.length,
      flashcardCount,
      tableCount,
      resourceCount: resourceHrefs.size,
    };
  }

  /** Clear all stored study notes. */
  async clear(): Promise<void> {
    await this.load();
    this.notes = [];
    await this.persist();
  }

  /** Export a structured Markdown Study Guide with TOC, tables, resources, and review flashcards. */
  exportStudyGuideMarkdown(courseTitle = 'Cisco NetAcad Study Guide'): string {
    const lines: string[] = [];
    const summary = this.getSummary();

    lines.push(`# ${courseTitle}`);
    lines.push('');
    lines.push(`- **Exported**: ${new Date().toISOString()}`);
    lines.push(`- **Lessons Captured**: ${summary.noteCount}`);
    lines.push(`- **Flashcards**: ${summary.flashcardCount}`);
    lines.push(`- **Tables**: ${summary.tableCount}`);
    lines.push(`- **Resources**: ${summary.resourceCount}`);
    lines.push('');

    if (this.notes.length === 0) {
      lines.push('_No lesson study notes captured yet. Sweep a reading page or click Capture Page._');
      lines.push('');
      return lines.join('\n');
    }

    lines.push('## Table of Contents');
    lines.push('');
    for (let i = 0; i < this.notes.length; i++) {
      const note = this.notes[i];
      lines.push(`${i + 1}. [${note.title}](#lesson-${i + 1})`);
    }
    lines.push('');

    for (let i = 0; i < this.notes.length; i++) {
      const note = this.notes[i];
      lines.push(`## <a id="lesson-${i + 1}"></a>${note.title}`);
      lines.push('');
      lines.push(`- **Source**: ${note.url}`);
      lines.push(`- **Captured**: ${note.capturedAt}`);
      lines.push('');

      if (note.headings.length > 0) {
        lines.push('### Key Sections');
        lines.push('');
        for (const h of note.headings) {
          lines.push(`- ${h}`);
        }
        lines.push('');
      }

      if (note.paragraphs.length > 0) {
        lines.push('### Summary Notes');
        lines.push('');
        for (const p of note.paragraphs) {
          lines.push(`- ${p}`);
        }
        lines.push('');
      }

      if (note.tables.length > 0) {
        lines.push('### Reference Tables');
        lines.push('');
        for (const tbl of note.tables) {
          if (tbl.caption) {
            lines.push(`**${tbl.caption}**`);
            lines.push('');
          }
          const colCount = Math.max(
            tbl.headers.length,
            ...tbl.rows.map((r) => r.length),
            1,
          );
          const headers =
            tbl.headers.length > 0
              ? tbl.headers
              : Array.from({ length: colCount }, (_, idx) => `Column ${idx + 1}`);
          lines.push(`| ${headers.map(escapeMarkdownCell).join(' | ')} |`);
          lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
          for (const row of tbl.rows) {
            const padded = Array.from({ length: headers.length }, (_, idx) =>
              escapeMarkdownCell(row[idx] ?? ''),
            );
            lines.push(`| ${padded.join(' | ')} |`);
          }
          lines.push('');
        }
      }

      if (note.resources.length > 0) {
        lines.push('### Downloadable Labs & Files');
        lines.push('');
        for (const res of note.resources) {
          lines.push(`- [${res.label}](${res.href})`);
        }
        lines.push('');
      }

      if (note.flashcards.length > 0) {
        lines.push('### Flashcards Review');
        lines.push('');
        for (const card of note.flashcards) {
          lines.push(`**Q:** ${card.front}`);
          lines.push('');
          lines.push('<details><summary>Show Answer</summary>');
          lines.push('');
          lines.push(card.back);
          lines.push('');
          lines.push('</details>');
          lines.push('');
        }
      }
    }

    return lines.join('\n');
  }

  /** Export RFC-4180 CSV (`Front,Back,Topic`) compatible with Anki and Quizlet. */
  exportFlashcardsCsv(): string {
    const rows: string[] = ['Front,Back,Topic'];
    for (const note of this.notes) {
      for (const card of note.flashcards) {
        rows.push(
          [
            escapeCsvCell(card.front),
            escapeCsvCell(card.back),
            escapeCsvCell(note.title),
          ].join(','),
        );
      }
    }
    return `${rows.join('\n')}\n`;
  }
}
