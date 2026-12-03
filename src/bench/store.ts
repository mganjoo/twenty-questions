import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ReasoningEffort } from "../engine/chat";
import type { GameResult, Target } from "../engine/types";
import { paths } from "./config";

export interface StoredTarget extends Target {
  private: boolean;
  jevCategory?: string;
  jevConfidence?: number;
}

const readJson = <T>(file: string, fallback: T): T => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);

export function writeJson(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

export function loadTargets(): StoredTarget[] {
  const load = (file: string, isPrivate: boolean) =>
    readJson<Array<Partial<Target>>>(file, []).map((t) => ({ ...t, redirects: t.redirects ?? [], private: isPrivate }) as StoredTarget);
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

export const gameId = (guesser: string, targetId: string, trial: number, effort?: ReasoningEffort) => {
  const slug = guesser.replace(/[^a-z0-9.]+/gi, "-");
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
