// Browser-safe helper to strip [L...] article line markers from answerer
// explanations before showing them behind ⓘ on the site.
export const stripCites = (s: string) =>
  s
    .replace(/\s*\[L\d+[^\]]*\]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim();
