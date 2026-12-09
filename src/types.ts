export type BrowserState = 'closed' | 'launching' | 'open' | 'error';

export type BrowserLaunchMode = 'chrome_dedicated' | 'chrome_cdp' | 'chrome_custom_dir';

export interface BrowserLaunchConfig {
  mode: BrowserLaunchMode;
  userDataDir?: string;
  profileDirectory?: string;
  cdpUrl?: string;
}

export type AuthState = 'unknown' | 'logged_out' | 'captcha' | 'logged_in';

export type RunnerStatus =
  | 'idle'
  | 'running'
  | 'paused_user'
  | 'paused_auth'
  | 'paused_assessment'
  | 'completed'
  | 'error';

export type AssessmentBehavior = 'pause' | 'skip';

export interface AutomationConfig {
  accordions: boolean;
  tabs: boolean;
  flipcards: boolean;
  carousels: boolean;
  hotgraphics: boolean;
  transcripts: boolean;
  smoothScroll: boolean;
  captureStudyNotes: boolean;
  stepDelayMs: number;
  maxPagesPerRun: number;
  onAssessment: AssessmentBehavior;
}

export interface CourseInfo {
  id: string;
  title: string;
  progressPercent: number | null;
  url: string | null;
  statusText: string;
}

export interface OutlineItem {
  id: string;
  title: string;
  type: 'module' | 'topic';
  completed: boolean;
  active: boolean;
  isAssessment: boolean;
  frameIndex: number;
}

export interface CourseOutline {
  courseTitle: string;
  url: string;
  totalTopics: number;
  completedTopics: number;
  readingTopics: number;
  completedReadingTopics: number;
  readingPercent: number;
  assessmentTopics: number;
  completedAssessmentTopics: number;
  computedPercent: number;
  reportedPercent: number | null;
  items: OutlineItem[];
  capturedAt: string;
}

export interface GuardAlert {
  kind: 'none' | 'auth' | 'captcha' | 'assessment';
  reason: string;
}

export interface PageInspection {
  url: string;
  title: string;
  headings: string[];
  guard: GuardAlert;
  widgets: {
    accordions: { total: number; collapsed: number };
    tabs: { total: number; unselected: number };
    flipcards: { total: number; unflipped: number };
    carousels: { total: number };
    hotgraphics: { total: number };
    transcripts: { total: number; collapsed: number };
    media: { total: number };
  };
  resources: { label: string; href: string }[];
  textExcerpt: string;
}

export interface SweepResult {
  url: string;
  title: string;
  guard: GuardAlert;
  accordionsOpened: number;
  tabsClicked: number;
  flipcardsFlipped: number;
  carouselSteps: number;
  hotgraphicsOpened: number;
  transcriptsOpened: number;
  scrollSteps: number;
  passesRun: number;
  studyNoteCaptured?: boolean;
  skippedReason?: string;
  errors: string[];
}

export interface StudyFlashcard {
  front: string;
  back: string;
  source: 'accordion' | 'flipcard' | 'definition';
}

export interface StudyTable {
  caption?: string;
  headers: string[];
  rows: string[][];
}

export interface LessonStudyNote {
  id: string;
  capturedAt: string;
  url: string;
  title: string;
  headings: string[];
  paragraphs: string[];
  flashcards: StudyFlashcard[];
  tables: StudyTable[];
  resources: { label: string; href: string }[];
}

export interface StudySummary {
  noteCount: number;
  flashcardCount: number;
  tableCount: number;
  resourceCount: number;
}

export interface ProgressSnapshot {
  id: string;
  capturedAt: string;
  courseTitle: string;
  url: string;
  completedTopics: number;
  totalTopics: number;
  computedPercent: number;
  reportedPercent: number | null;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: 'info' | 'action' | 'warn' | 'pause' | 'error';
  message: string;
  details?: Record<string, unknown>;
}

export const DEFAULT_AUTOMATION_CONFIG: AutomationConfig = {
  accordions: true,
  tabs: true,
  flipcards: true,
  carousels: true,
  hotgraphics: true,
  transcripts: true,
  smoothScroll: true,
  captureStudyNotes: true,
  stepDelayMs: 350,
  maxPagesPerRun: 25,
  onAssessment: 'pause',
};
