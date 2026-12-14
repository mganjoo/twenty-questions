import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ReasoningEffort } from "../engine/chat";
import { type EffortSchedule, effortScheduleSlug } from "../engine/guesser";
import type { GameResult, Target } from "../engine/types";
import { ROOT, SEASON, paths } from "./config";

export interface StoredTarget extends Target {
  private: boolean;
  jevCategory?: string;
  jevConfidence?: number;
}

export interface BenchScopeOpts {
  suite?: string;
  targetsFile?: string;
}

export interface BenchStore {
  readonly isExternal: boolean;
  readonly suite?: string;
  readonly suiteDir?: string;
  readonly targetsFile?: string;
  loadTargets(): StoredTarget[];
  saveTargets(targets: StoredTarget[]): void;
  articleDir(t: StoredTarget): string;
  articlePath(t: StoredTarget): string;
  loadArticle(t: StoredTarget): string;
  resultPath(t: StoredTarget, run: string, id: string): string;
  runMetaPath(run: string): string;
  loadResults(run: string): Array<GameResult & { private: boolean }>;
  reportDir(run: string): string;
  accuracyDetailPath(run: string): string;
}

const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function validatePathSegment(label: string, value: string): string {
  if (!SEGMENT_RE.test(value) || value.includes("..")) {
    throw new Error(`invalid ${label} ${JSON.stringify(value)} (must match ${SEGMENT_RE.source})`);
  }
  return value;
}

const PROTECTED_DIRS = [
  resolve(ROOT, "benchmark"),
  resolve(ROOT, "private"),
  resolve(ROOT, "results"),
  resolve(ROOT, "web/public/data"),
];

function isInsideOrEqual(candidate: string, dir: string): boolean {
  const rel = relative(dir, resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function assertExternalScope(candidatePaths: string[]): void {
  for (const p of candidatePaths) {
    const resolved = resolve(p);
    for (const dir of PROTECTED_DIRS) {
      if (isInsideOrEqual(resolved, dir)) {
        throw new Error(`external suite path ${JSON.stringify(p)} cannot be inside protected directory ${JSON.stringify(dir)}`);
      }
    }
  }
}

const readJson = <T>(file: string, fallback: T): T => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);

export function writeJson(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function normalizeTarget(t: Partial<Target>, isPrivate: boolean): StoredTarget {
  return {
    ...t,
    category: t.category ?? "",
    redirects: t.redirects ?? [],
    private: isPrivate,
  } as StoredTarget;
}

export function loadTargets(): StoredTarget[] {
  const load = (file: string, isPrivate: boolean) =>
    readJson<Array<Partial<Target>>>(file, []).map((t) => normalizeTarget(t, isPrivate));
  const pub = load(paths.publicTargets, false);
  const priv = load(paths.privateTargets, true);
  return [...pub, ...priv];
}

export function saveTargets(targets: StoredTarget[]): void {
  const strip = ({ private: _, ...t }: StoredTarget) => t;
  writeJson(paths.publicTargets, targets.filter((t) => !t.private).map(strip));
  writeJson(paths.privateTargets, targets.filter((t) => t.private).map(strip));
}

export const articlePath = (t: StoredTarget) => join(paths.articles(t.private), `${t.id}.md`);

export function loadArticle(t: StoredTarget): string {
  return readFileSync(articlePath(t), "utf8");
}

export const gameId = (
  guesser: string,
  targetId: string,
  trial: number,
  effort?: ReasoningEffort,
  effortSchedule?: EffortSchedule | string,
) => {
  if (effort !== undefined && effortSchedule !== undefined) {
    throw new Error("gameId cannot specify both fixed effort and effortSchedule");
  }
  const slug = guesser.replace(/[^a-z0-9.]+/gi, "-");
  if (effortSchedule !== undefined) {
    return `${slug}--${effortScheduleSlug(effortSchedule)}__${targetId}__t${trial}`;
  }
  return `${effort ? `${slug}--${effort}` : slug}__${targetId}__t${trial}`;
};

export const resultPath = (t: StoredTarget, run: string, id: string) => join(paths.results(t.private, run), `${id}.json`);

export function loadResults(run: string): Array<GameResult & { private: boolean }> {
  const out: Array<GameResult & { private: boolean }> = [];
  for (const isPrivate of [false, true]) {
    const dir = paths.results(isPrivate, run);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      out.push({ ...JSON.parse(readFileSync(join(dir, f), "utf8")), private: isPrivate });
    }
  }
  return out;
}

export function resolveBenchStore(opts?: BenchScopeOpts): BenchStore {
  const suite = opts?.suite?.trim() || undefined;
  const targetsFileOpt = opts?.targetsFile?.trim() || undefined;
  if (!suite && !targetsFileOpt) {
    return {
      isExternal: false,
      loadTargets,
      saveTargets,
      articleDir: (t) => paths.articles(t.private),
      articlePath,
      loadArticle,
      resultPath,
      runMetaPath: (run) => join(paths.results(true, run), "..", `${run}.meta.json`),
      loadResults,
      reportDir: (run) => join(paths.webData, SEASON, run),
      accuracyDetailPath: (run) => join(paths.results(true, run), "..", `${run}-accuracy-detail.json`),
    };
  }

  if (suite) validatePathSegment("suite", suite);
  const suiteDir = suite ? join(paths.suites, suite) : dirname(resolve(targetsFileOpt!));
  const targetsFile = targetsFileOpt ? resolve(targetsFileOpt) : join(suiteDir, "targets.json");
  const articlesDir = join(suiteDir, "articles");
  const resultsRoot = join(suiteDir, "results");
  const reportsRoot = join(suiteDir, "reports");
  assertExternalScope([suiteDir, targetsFile, articlesDir, resultsRoot, reportsRoot]);

  const extArticlePath = (t: StoredTarget) => join(articlesDir, `${t.id}.md`);
  const resultsDir = (run: string) => join(resultsRoot, validatePathSegment("run", run));
  const reportDir = (run: string) => join(reportsRoot, validatePathSegment("run", run));

  return {
    isExternal: true,
    ...(suite ? { suite } : {}),
    suiteDir,
    targetsFile,
    loadTargets: () => readJson<Array<Partial<Target>>>(targetsFile, []).map((t) => normalizeTarget(t, false)),
    saveTargets: (targets) => {
      const strip = ({ private: _, ...t }: StoredTarget) => t;
      writeJson(targetsFile, targets.map(strip));
    },
    articleDir: () => articlesDir,
    articlePath: extArticlePath,
    loadArticle: (t) => readFileSync(extArticlePath(t), "utf8"),
    resultPath: (_t, run, id) => join(resultsDir(run), `${id}.json`),
    runMetaPath: (run) => join(resultsRoot, `${validatePathSegment("run", run)}.meta.json`),
    loadResults: (run) => {
      const dir = resultsDir(run);
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => ({ ...JSON.parse(readFileSync(join(dir, f), "utf8")), private: false }));
    },
    reportDir,
    accuracyDetailPath: (run) => join(reportDir(run), `${validatePathSegment("run", run)}-accuracy-detail.json`),
  };
}
