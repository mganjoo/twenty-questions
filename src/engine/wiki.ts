const API = "https://en.wikipedia.org/w/api.php";
const REST = "https://wikimedia.org/api/rest_v1";
const AGENT = "twenty-questions-benchmark/0.1 (open-source research project)";

const SKIP_SECTIONS = new Set([
  "see also", "notes", "references", "citations", "sources", "further reading", "external links", "bibliography",
]);

export interface Article {
  title: string;
  revid: number;
  markdown: string;
  summary: string;
}

type Fetch = typeof fetch;

async function getJson(url: string, fetchFn: Fetch, attempts = 6): Promise<any> {
  const isBrowser = "document" in globalThis;
  for (let i = 0; ; i++) {
    const res = await fetchFn(url, { headers: isBrowser ? { "Api-User-Agent": AGENT } : { "User-Agent": AGENT } });
    if (res.ok) return res.json();
    if ((res.status !== 429 && res.status < 500) || i + 1 >= attempts) throw new Error(`wikipedia ${res.status} for ${url}`);
    const wait = Number(res.headers.get("retry-after")) * 1000 || 2000 * 2 ** i;
    await new Promise((r) => setTimeout(r, Math.min(wait, 60_000)));
  }
}

const apiUrl = (params: Record<string, string>) =>
  `${API}?${new URLSearchParams({ format: "json", formatversion: "2", origin: "*", ...params })}`;

export function extractToMarkdown(title: string, revid: number, extract: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of extract.split("\n")) {
    const m = line.match(/^(={2,6})\s*(.*?)\s*\1$/);
    if (m) {
      const level = m[1]!.length;
      if (level === 2) skipping = SKIP_SECTIONS.has(m[2]!.toLowerCase());
      if (!skipping) out.push(`${"#".repeat(level)} ${m[2]}`);
      continue;
    }
    if (!skipping) out.push(line);
  }
  const body = out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\(\s*;\s*/g, "(").trim();
  const url = `https://en.wikipedia.org/w/index.php?title=${encodeURIComponent(title)}&oldid=${revid}`;
  return `# ${title}\n\nSource: ${url}\n\n${body}\n`;
}

export function firstParagraph(markdown: string): string {
  return markdown.split("\n\n").find((p) => p.trim() && !p.startsWith("#") && !p.startsWith("Source:"))?.trim() ?? "";
}

export async function fetchArticle(title: string, fetchFn: Fetch = fetch): Promise<Article> {
  const data = await getJson(
    apiUrl({ action: "query", redirects: "1", titles: title, prop: "extracts|revisions", rvprop: "ids", explaintext: "1", exsectionformat: "wiki" }),
    fetchFn,
  );
  const page = data.query.pages[0];
  if (page.missing) throw new Error(`no Wikipedia article titled ${JSON.stringify(title)}`);
  const markdown = extractToMarkdown(page.title, page.revisions[0].revid, page.extract);
  return { title: page.title, revid: page.revisions[0].revid, markdown, summary: firstParagraph(markdown) };
}

// The article a title lands on after Wikipedia's redirects and normalisation.
export async function resolveTitle(title: string, fetchFn: Fetch = fetch): Promise<string> {
  const data = await getJson(apiUrl({ action: "query", redirects: "1", titles: title }), fetchFn, 1);
  return data.query.pages[0]?.title ?? title;
}

export async function fetchRedirects(title: string, fetchFn: Fetch = fetch): Promise<string[]> {
  const names: string[] = [];
  let cont: Record<string, string> = {};
  for (let i = 0; i < 10; i++) {
    const data = await getJson(
      apiUrl({ action: "query", titles: title, prop: "redirects", rdlimit: "max", rdnamespace: "0", ...cont }),
      fetchFn,
    );
    for (const r of data.query.pages[0]?.redirects ?? []) names.push(r.title);
    if (!data.continue) break;
    cont = data.continue;
  }
  return names;
}

export async function annualViews(title: string, endYear: number, fetchFn: Fetch = fetch): Promise<number> {
  const slug = encodeURIComponent(title.replace(/ /g, "_"));
  const url = `${REST}/metrics/pageviews/per-article/en.wikipedia/all-access/user/${slug}/monthly/${endYear - 1}110100/${endYear}103100`;
  const data = await getJson(url, fetchFn);
  return (data.items ?? []).reduce((sum: number, it: { views: number }) => sum + it.views, 0);
}

export interface SearchHit {
  title: string;
  description: string;
  thumbnail?: string;
}

// Folds case, accents and punctuation so a query can be compared with a title.
const fold = (s: string) =>
  s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/['()ʼ,–-]/g, " ").replace(/\s+/g, " ").trim();

// True when the query starts the title, or starts a later word in it.
export function titleMatches(query: string, title: string): boolean {
  const q = fold(query);
  if (!q) return false;
  const t = fold(title);
  return t.startsWith(q) || t.includes(` ${q}`);
}

export async function searchArticles(query: string, fetchFn: Fetch = fetch, limit = 6): Promise<SearchHit[]> {
  if (!query.trim()) return [];
  // Over-fetch: redirects and fuzzy matches are filtered out below.
  const data = await getJson(
    apiUrl({
      action: "query", generator: "prefixsearch", gpssearch: query, gpslimit: String(limit * 3), redirects: "1",
      prop: "description|pageimages", piprop: "thumbnail", pithumbsize: "120",
    }),
    fetchFn,
  );
  const pages: any[] = data.query?.pages ?? [];
  return pages
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .filter((p) => titleMatches(query, p.title ?? ""))
    .filter((p) => !/disambiguation/i.test(p.description ?? ""))
    .slice(0, limit)
    .map((p) => ({ title: p.title, description: p.description ?? "", thumbnail: p.thumbnail?.source }));
}
