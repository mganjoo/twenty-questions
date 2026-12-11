import { existsSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Target, TargetCategory } from "../engine/types";
import { type SearchHit, type TitleResolution, resolveTitlesBatch, searchArticles } from "../engine/wiki";
import { slugify } from "./adversarial/types";
import { paths } from "./config";
import { assertExternalScope, validatePathSegment, writeJson } from "./store";

export type ImportFormat = "auto" | "json" | "csv" | "txt";

export interface ImportOverride {
  title: string | null;
  category?: TargetCategory;
  tier?: Target["tier"];
  id?: string;
  note?: string;
}

export interface ImportOptions {
  suite?: string;
  input: string;
  format: ImportFormat;
  titleField?: string;
  urlField?: string;
  categoryField?: string;
  tierField?: string;
  defaultCategory: TargetCategory;
  aliasSep?: string;
  overridesPath?: string;
  reportPath?: string;
  outPath?: string;
  noSuggest: boolean;
  allowPartial: boolean;
}

export interface RawImportRow {
  raw: string;
  queryTitle: string;
  category: TargetCategory;
  tier?: Target["tier"];
  id?: string;
  aliases: string[];
}

export interface UnresolvedItem {
  raw: string;
  queryTitle: string;
  category: TargetCategory;
  status: "disambiguation" | "non_mainspace" | "missing";
  resolvedTitle?: string;
  description?: string;
  suggestions?: SearchHit[];
}

export interface ImportReport {
  suite?: string;
  input: string;
  generatedAt: string;
  counts: {
    input: number;
    skipped: number;
    exact: number;
    redirected: number;
    disambiguation: number;
    non_mainspace: number;
    missing: number;
    deduped: number;
    written: number;
  };
  redirected: Array<{ raw: string; queryTitle: string; resolvedTitle: string; description?: string }>;
  unresolved: UnresolvedItem[];
  skipped: Array<{ raw: string; note?: string }>;
  deduped: Array<{ raw: string; resolvedTitle: string; keptId: string }>;
}

const DEFAULT_TITLE_FIELDS = ["wikipedia_title", "wiki_title", "reference_wiki_title", "title", "canonical_name", "subject", "name", "entity", "word"];
const DEFAULT_URL_FIELDS = ["reference_url", "wikipedia_url", "wiki_url"];
const DEFAULT_CATEGORY_FIELDS = ["category", "entity_type", "domain", "theme"];
const TIERS = new Set(["easy", "medium", "hard"]);

export function extractWikiTitleFromUrl(url: string): string | undefined {
  const m = url.match(/\/wiki\/([^#?]+)/);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]!).replace(/_/g, " ").trim() || undefined;
  } catch {
    return m[1]!.replace(/_/g, " ").trim() || undefined;
  }
}

/** RFC-4180 CSV parser supporting quoted fields, escaped quotes, and CRLF/LF newlines. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  }
  return rows;
}

function splitAliases(raw: string, aliasSep?: string): { primary: string; aliases: string[] } {
  if (!aliasSep) return { primary: raw.trim(), aliases: [] };
  const parts = raw
    .split(aliasSep)
    .map((p) => p.trim())
    .filter(Boolean);
  return { primary: parts[0] ?? raw.trim(), aliases: parts.slice(1) };
}

function pickField(obj: Record<string, unknown>, explicit: string | undefined, fallbacks: string[]): string | undefined {
  if (explicit !== undefined) {
    const v = obj[explicit];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  }
  for (const key of fallbacks) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function parseTier(v: unknown): Target["tier"] | undefined {
  return typeof v === "string" && TIERS.has(v.trim().toLowerCase()) ? (v.trim().toLowerCase() as Target["tier"]) : undefined;
}

export function parseImportInput(
  content: string,
  format: ImportFormat,
  inputPath: string,
  opts: Pick<ImportOptions, "titleField" | "urlField" | "categoryField" | "tierField" | "defaultCategory" | "aliasSep">,
): RawImportRow[] {
  let fmt = format;
  if (fmt === "auto") {
    const ext = extname(inputPath).toLowerCase();
    if (ext === ".json") fmt = "json";
    else if (ext === ".csv") fmt = "csv";
    else fmt = "txt";
  }

  if (fmt === "txt") {
    const rows: RawImportRow[] = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const { primary, aliases } = splitAliases(trimmed, opts.aliasSep);
      if (!primary) continue;
      rows.push({ raw: primary, queryTitle: primary, category: opts.defaultCategory, aliases });
    }
    return rows;
  }

  if (fmt === "csv") {
    const grid = parseCsv(content);
    if (grid.length < 2) return [];
    const header = grid[0]!.map((h) => h.trim());
    const idxOf = (explicit: string | undefined, fallbacks: string[]) => {
      if (explicit !== undefined) {
        const i = header.findIndex((h) => h === explicit || h.toLowerCase() === explicit.toLowerCase());
        return i >= 0 ? i : -1;
      }
      for (const f of fallbacks) {
        const i = header.findIndex((h) => h.toLowerCase() === f.toLowerCase());
        if (i >= 0) return i;
      }
      return -1;
    };
    const titleIdx = idxOf(opts.titleField, DEFAULT_TITLE_FIELDS);
    const urlIdx = idxOf(opts.urlField, DEFAULT_URL_FIELDS);
    if (titleIdx === -1 && urlIdx === -1) {
      throw new Error(`CSV ${inputPath} has no recognizable title column (headers: ${header.join(", ")})`);
    }
    const catIdx = idxOf(opts.categoryField, DEFAULT_CATEGORY_FIELDS);
    const tierIdx = idxOf(opts.tierField, ["tier"]);
    const idIdx = idxOf(undefined, ["id"]);

    const rows: RawImportRow[] = [];
    for (const cols of grid.slice(1)) {
      const rawCell = titleIdx >= 0 ? (cols[titleIdx] ?? "").trim() : "";
      const urlCell = urlIdx >= 0 ? (cols[urlIdx] ?? "").trim() : "";
      const urlTitle = urlCell ? extractWikiTitleFromUrl(urlCell) : undefined;
      const { primary, aliases } = splitAliases(rawCell || urlTitle || "", opts.aliasSep);
      if (!primary) continue;
      const category = (catIdx >= 0 ? (cols[catIdx] ?? "").trim() : "") || opts.defaultCategory;
      const tier = tierIdx >= 0 ? parseTier(cols[tierIdx]) : undefined;
      const id = idIdx >= 0 ? (cols[idIdx] ?? "").trim() || undefined : undefined;
      rows.push({
        raw: primary,
        queryTitle: urlTitle ?? primary,
        category,
        ...(tier ? { tier } : {}),
        ...(id ? { id } : {}),
        aliases,
      });
    }
    return rows;
  }

  // JSON
  const parsed = JSON.parse(content) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`JSON input ${inputPath} must be an array`);
  const rows: RawImportRow[] = [];
  for (const item of parsed) {
    if (typeof item === "string") {
      const { primary, aliases } = splitAliases(item, opts.aliasSep);
      if (!primary) continue;
      rows.push({ raw: primary, queryTitle: primary, category: opts.defaultCategory, aliases });
      continue;
    }
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const rawVal = pickField(rec, opts.titleField, DEFAULT_TITLE_FIELDS);
    const urlVal = pickField(rec, opts.urlField, DEFAULT_URL_FIELDS);
    const urlTitle = urlVal ? extractWikiTitleFromUrl(urlVal) : undefined;
    const { primary, aliases: splitAl } = splitAliases(rawVal ?? urlTitle ?? "", opts.aliasSep);
    if (!primary) continue;
    const extraAliases = Array.isArray(rec.aliases)
      ? rec.aliases.filter((a): a is string => typeof a === "string" && a.trim() !== "").map((a) => a.trim())
      : [];
    const category = pickField(rec, opts.categoryField, DEFAULT_CATEGORY_FIELDS) ?? opts.defaultCategory;
    const tier = parseTier(opts.tierField ? rec[opts.tierField] : rec.tier);
    const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
    rows.push({
      raw: primary,
      queryTitle: urlTitle ?? primary,
      category,
      ...(tier ? { tier } : {}),
      ...(id ? { id } : {}),
      aliases: [...new Set([...splitAl, ...extraAliases])],
    });
  }
  return rows;
}

export function parseImportArgs(argv: string[]): ImportOptions {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  const { values } = parseArgs({
    args,
    options: {
      suite: { type: "string" },
      input: { type: "string" },
      format: { type: "string", default: "auto" },
      "title-field": { type: "string" },
      "url-field": { type: "string" },
      "category-field": { type: "string" },
      "tier-field": { type: "string" },
      "default-category": { type: "string", default: "" },
      "alias-sep": { type: "string" },
      overrides: { type: "string" },
      report: { type: "string" },
      out: { type: "string" },
      "no-suggest": { type: "boolean", default: false },
      "allow-partial": { type: "boolean", default: false },
    },
  });
  if (!values.input) throw new Error("--input is required");
  if (!values.suite && !values.out) throw new Error("--suite or --out is required");
  const format = values.format as ImportFormat;
  if (!["auto", "json", "csv", "txt"].includes(format)) {
    throw new Error(`invalid --format ${JSON.stringify(format)} (expected auto, json, csv, or txt)`);
  }
  return {
    ...(values.suite ? { suite: validatePathSegment("suite", values.suite.trim()) } : {}),
    input: resolve(values.input),
    format,
    ...(values["title-field"] ? { titleField: values["title-field"] } : {}),
    ...(values["url-field"] ? { urlField: values["url-field"] } : {}),
    ...(values["category-field"] ? { categoryField: values["category-field"] } : {}),
    ...(values["tier-field"] ? { tierField: values["tier-field"] } : {}),
    defaultCategory: values["default-category"] ?? "",
    ...(values["alias-sep"] ? { aliasSep: values["alias-sep"] } : {}),
    ...(values.overrides ? { overridesPath: resolve(values.overrides) } : {}),
    ...(values.report ? { reportPath: resolve(values.report) } : {}),
    ...(values.out ? { outPath: resolve(values.out) } : {}),
    noSuggest: values["no-suggest"]!,
    allowPartial: values["allow-partial"]!,
  };
}

function lookupOverride(overrides: Record<string, ImportOverride>, raw: string): ImportOverride | undefined {
  if (Object.hasOwn(overrides, raw)) return overrides[raw];
  const lower = raw.trim().toLowerCase();
  for (const [k, v] of Object.entries(overrides)) {
    if (k.trim().toLowerCase() === lower) return v;
  }
  return undefined;
}

export async function runImport(
  opts: ImportOptions,
  deps: {
    fetchFn?: typeof fetch;
    log?: (msg: string) => void;
  } = {},
): Promise<{ targets: Target[]; report: ImportReport; outPath: string; reportPath: string }> {
  const fetchFn = deps.fetchFn ?? fetch;
  const log = deps.log ?? console.log;

  const suiteDir = opts.suite ? join(paths.suites, opts.suite) : undefined;
  const outPath = opts.outPath ?? join(suiteDir!, "targets.json");
  const reportPath = opts.reportPath ?? join(suiteDir ?? resolve(outPath, ".."), "import-report.json");
  const defaultOverridesPath = suiteDir ? join(suiteDir, "overrides.json") : undefined;
  const overridesPath = opts.overridesPath ?? (defaultOverridesPath && existsSync(defaultOverridesPath) ? defaultOverridesPath : undefined);

  assertExternalScope([outPath, reportPath, ...(suiteDir ? [suiteDir] : [])]);

  const content = readFileSync(opts.input, "utf8");
  const rawRows = parseImportInput(content, opts.format, opts.input, opts);
  const overrides: Record<string, ImportOverride> = overridesPath && existsSync(overridesPath)
    ? (JSON.parse(readFileSync(overridesPath, "utf8")) as Record<string, ImportOverride>)
    : {};

  const skipped: ImportReport["skipped"] = [];
  const active: RawImportRow[] = [];
  for (const row of rawRows) {
    const ov = lookupOverride(overrides, row.raw);
    if (ov) {
      if (ov.title === null) {
        skipped.push({ raw: row.raw, ...(ov.note ? { note: ov.note } : {}) });
        continue;
      }
      active.push({
        ...row,
        queryTitle: ov.title,
        ...(ov.category !== undefined ? { category: ov.category } : {}),
        ...(ov.tier !== undefined ? { tier: ov.tier } : {}),
        ...(ov.id !== undefined ? { id: ov.id } : {}),
      });
    } else {
      active.push(row);
    }
  }

  const resolutions: TitleResolution[] = await resolveTitlesBatch(
    active.map((r) => r.queryTitle),
    fetchFn,
  );

  let exact = 0;
  let redirectedCount = 0;
  let disambiguation = 0;
  let nonMainspace = 0;
  let missing = 0;
  const redirected: ImportReport["redirected"] = [];
  const unresolved: UnresolvedItem[] = [];
  const deduped: ImportReport["deduped"] = [];

  const targets: Target[] = [];
  const byCanonicalTitle = new Map<string, Target>();
  const usedIds = new Set<string>();

  for (let i = 0; i < active.length; i++) {
    const row = active[i]!;
    const res = resolutions[i]!;
    if (res.status === "disambiguation" || res.status === "non_mainspace" || res.status === "missing") {
      if (res.status === "disambiguation") disambiguation++;
      else if (res.status === "non_mainspace") nonMainspace++;
      else missing++;
      const suggestions =
        !opts.noSuggest && res.status !== "non_mainspace"
          ? await searchArticles(row.queryTitle, fetchFn, 5).catch(() => [])
          : undefined;
      unresolved.push({
        raw: row.raw,
        queryTitle: row.queryTitle,
        category: row.category,
        status: res.status,
        ...(res.resolvedTitle ? { resolvedTitle: res.resolvedTitle } : {}),
        ...(res.description ? { description: res.description } : {}),
        ...(suggestions ? { suggestions } : {}),
      });
      continue;
    }

    const title = res.resolvedTitle!;
    if (res.status === "exact") exact++;
    else {
      redirectedCount++;
      redirected.push({
        raw: row.raw,
        queryTitle: row.queryTitle,
        resolvedTitle: title,
        ...(res.description ? { description: res.description } : {}),
      });
    }

    const existing = byCanonicalTitle.get(title);
    if (existing) {
      if (existing.category !== row.category) {
        throw new Error(
          `duplicate canonical Wikipedia title ${JSON.stringify(title)} with conflicting categories (${JSON.stringify(existing.category)} vs ${JSON.stringify(row.category)}); resolve via overrides.json`,
        );
      }
      deduped.push({ raw: row.raw, resolvedTitle: title, keptId: existing.id });
      continue;
    }

    const baseId = row.id ?? slugify(title);
    let id = baseId;
    for (let suffix = 2; usedIds.has(id); suffix++) id = `${baseId}-${suffix}`;
    usedIds.add(id);

    const extraRedirects = [...new Set([row.raw, ...row.aliases].filter((a) => a && a !== title))];
    const target: Target = {
      id,
      title,
      category: row.category,
      redirects: extraRedirects,
      ...(row.tier ? { tier: row.tier } : {}),
    };
    byCanonicalTitle.set(title, target);
    targets.push(target);
  }

  const report: ImportReport = {
    ...(opts.suite ? { suite: opts.suite } : {}),
    input: opts.input,
    generatedAt: new Date().toISOString(),
    counts: {
      input: rawRows.length,
      skipped: skipped.length,
      exact,
      redirected: redirectedCount,
      disambiguation,
      non_mainspace: nonMainspace,
      missing,
      deduped: deduped.length,
      written: unresolved.length === 0 || opts.allowPartial ? targets.length : 0,
    },
    redirected,
    unresolved,
    skipped,
    deduped,
  };

  writeJson(reportPath, report);
  log(
    `import: ${rawRows.length} input -> ${exact} exact, ${redirectedCount} redirected, ${disambiguation} disambig, ${missing} missing, ${nonMainspace} non-mainspace, ${skipped.length} skipped, ${deduped.length} deduped`,
  );
  log(`report: ${reportPath}`);

  if (unresolved.length > 0 && !opts.allowPartial) {
    throw new Error(
      `import blocked: ${unresolved.length} unresolved title(s) (${disambiguation} disambiguation, ${missing} missing, ${nonMainspace} non-mainspace). Inspect ${reportPath}, add overrides.json, or re-run with --allow-partial.`,
    );
  }

  writeJson(outPath, targets);
  log(`wrote ${targets.length} targets -> ${outPath}`);
  return { targets, report, outPath, reportPath };
}
