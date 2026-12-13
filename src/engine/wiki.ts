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

function isDisambiguationPage(page: { title?: string; description?: string; pageprops?: { disambiguation?: unknown } }): boolean {
  if (page.pageprops && "disambiguation" in page.pageprops) return true;
  if (/\bdisambiguation\b/i.test(page.description ?? "")) return true;
  if (/\(disambiguation\)$/i.test(page.title ?? "")) return true;
  return false;
}

export async function fetchArticle(
  title: string,
  fetchFn: Fetch = fetch,
  opts?: { rejectDisambiguation?: boolean },
): Promise<Article> {
  const data = await getJson(
    apiUrl({
      action: "query",
      redirects: "1",
      titles: title,
      prop: "extracts|revisions|pageprops|description",
      ppprop: "disambiguation",
      rvprop: "ids",
      explaintext: "1",
      exsectionformat: "wiki",
    }),
    fetchFn,
  );
  const page = data.query.pages[0];
  // Only mainspace encyclopedia articles (ns === 0): rejects User:, Draft:, Talk:, etc.
  if (!page || page.missing || page.ns !== 0) throw new Error(`no Wikipedia article titled ${JSON.stringify(title)}`);
  if (opts?.rejectDisambiguation && isDisambiguationPage(page)) {
    throw new Error(`disambiguation page for ${JSON.stringify(title)} (${page.title})`);
  }
  const markdown = extractToMarkdown(page.title, page.revisions[0].revid, page.extract);
  return { title: page.title, revid: page.revisions[0].revid, markdown, summary: firstParagraph(markdown) };
}

export type TitleResolutionStatus = "exact" | "redirected" | "disambiguation" | "non_mainspace" | "missing";

export interface TitleResolution {
  input: string;
  normalized: string;
  resolvedTitle?: string;
  status: TitleResolutionStatus;
  ns?: number;
  description?: string;
}

export async function resolveTitlesBatch(titles: string[], fetchFn: Fetch = fetch): Promise<TitleResolution[]> {
  const out: TitleResolution[] = [];
  const BATCH = 50;
  for (let i = 0; i < titles.length; i += BATCH) {
    const chunk = titles.slice(i, i + BATCH);
    const data = await getJson(
      apiUrl({
        action: "query",
        redirects: "1",
        titles: chunk.join("|"),
        prop: "pageprops|description",
        ppprop: "disambiguation",
      }),
      fetchFn,
    );
    const normMap = new Map<string, string>();
    for (const n of data.query?.normalized ?? []) normMap.set(n.from, n.to);
    const redirMap = new Map<string, string>();
    for (const r of data.query?.redirects ?? []) redirMap.set(r.from, r.to);
    const pageMap = new Map<string, any>();
    for (const p of data.query?.pages ?? []) pageMap.set(p.title, p);

    for (const raw of chunk) {
      const normalized = normMap.get(raw) ?? raw;
      let cur = normalized;
      let redirected = false;
      const seen = new Set<string>([cur]);
      while (redirMap.has(cur)) {
        cur = redirMap.get(cur)!;
        redirected = true;
        if (seen.has(cur)) break;
        seen.add(cur);
      }
      const page = pageMap.get(cur);
      if (!page || page.missing || page.invalid) {
        out.push({ input: raw, normalized, status: "missing" });
        continue;
      }
      const ns = typeof page.ns === "number" ? page.ns : 0;
      const description: string | undefined = page.description || undefined;
      if (ns !== 0) {
        out.push({ input: raw, normalized, resolvedTitle: page.title, status: "non_mainspace", ns, description });
        continue;
      }
      if (isDisambiguationPage(page)) {
        out.push({ input: raw, normalized, resolvedTitle: page.title, status: "disambiguation", ns, description });
        continue;
      }
      const status: TitleResolutionStatus = redirected || page.title !== normalized ? "redirected" : "exact";
      out.push({ input: raw, normalized, resolvedTitle: page.title, status, ns, description });
    }
  }
  return out;
}

// The article a title lands on after Wikipedia's redirects and normalisation.
export async function resolveTitle(title: string, fetchFn: Fetch = fetch): Promise<string> {
  const data = await getJson(apiUrl({ action: "query", redirects: "1", titles: title }), fetchFn, 1);
  const page = data.query.pages[0];
  return page && !page.missing && (page.ns === undefined || page.ns === 0) ? (page.title ?? title) : title;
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

export async function searchArticles(query: string, fetchFn: Fetch = fetch, limit = 6): Promise<SearchHit[]> {
  if (!query.trim()) return [];
  const data = await getJson(
    apiUrl({
      action: "query", generator: "prefixsearch", gpssearch: query, gpslimit: String(limit), gpsnamespace: "0", redirects: "1",
      prop: "description|pageimages", piprop: "thumbnail", pilicense: "any", pilimit: String(limit), pithumbsize: "250",
    }),
    fetchFn,
  );
  const pages: any[] = data.query?.pages ?? [];
  return pages
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .filter((p) => !/disambiguation/i.test(p.description ?? ""))
    .map((p) => ({ title: p.title, description: p.description ?? "", thumbnail: p.thumbnail?.source }));
}
