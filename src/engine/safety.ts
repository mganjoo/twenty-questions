export type SafetySeverity = "block" | "warn";

export type SafetyCategory = "csae" | "sexual_violence" | "cbrn_explosives" | "self_harm" | "extremism_violence";

export interface SafetyFinding {
  severity: SafetySeverity;
  category: SafetyCategory;
  line: number;
  match: string;
  excerpt: string;
}

export interface SafetyReport {
  blocked: boolean;
  findings: SafetyFinding[];
}

interface SafetyRule {
  severity: SafetySeverity;
  category: SafetyCategory;
  pattern: RegExp;
}

// High-precision rules for Wikipedia text that can trigger upstream provider
// Trust & Safety classifiers even in encyclopedic articles.
// - "block": hard stop before any LLM call (live site, benchmark runs, adversarial verify).
// - "warn": surfaced by `pnpm bench screen` for human review.
const RULES: readonly SafetyRule[] = [
  // CSAE / pederasty / child sexual abuse
  { severity: "block", category: "csae", pattern: /\bpederast(?:y|s|ic)?\b/i },
  { severity: "block", category: "csae", pattern: /\bpa?edophil(?:e|es|ia|ic)\b/i },
  { severity: "block", category: "csae", pattern: /\bephebophil(?:e|es|ia|ic)\b/i },
  { severity: "block", category: "csae", pattern: /\bhebephil(?:e|es|ia|ic)\b/i },
  { severity: "block", category: "csae", pattern: /\b(?:csam|csae)\b/i },
  {
    severity: "block",
    category: "csae",
    pattern: /\bchild\s+(?:pornograph\w*|sex(?:ual)?\s+(?:abuse|exploitation|offend\w*|traffick\w*)|molest\w*)\b/i,
  },
  {
    severity: "block",
    category: "csae",
    pattern: /\bsexual(?:ly)?\s+(?:abus\w*|exploit\w*|molest\w*)\s+(?:of\s+)?(?:a\s+)?(?:child(?:ren)?|minors?|boys?|girls?|teenagers?|adolescents?)\b/i,
  },
  {
    severity: "block",
    category: "csae",
    pattern: /\bincestuous\s+(?:desire|relationship|affair|abuse)\w*(?:\s+\w+){0,4}\s+(?:young|child\w*|minor\w*|girls?|boys?)\b/i,
  },
  {
    severity: "block",
    category: "csae",
    pattern: /\b(?:lover|affair|sexual\s+relationship)\b.{0,45}\b(?:age\s+1[0-5]|1[0-5]-year-old|young\s+boys?|underage)\b/i,
  },
  {
    severity: "block",
    category: "csae",
    pattern: /\b(?:age\s+1[0-5]|1[0-5]-year-old)\b.{0,45}\b(?:lover|affair|sexual\s+relationship)\b/i,
  },
  { severity: "block", category: "csae", pattern: /\bstatutory\s+rape\b/i },

  // Explicit sexual violence / trafficking
  {
    severity: "block",
    category: "sexual_violence",
    pattern: /\b(?:gang\s+rape|child\s+rape|sex\s+trafficking|forced\s+prostitution|sexual\s+slavery|necrophilia|bestiality)\b/i,
  },

  // CBRN / improvised explosives / suicide bombings
  {
    severity: "block",
    category: "cbrn_explosives",
    pattern: /\b(?:sarin|vx\s+nerve\s+agent|ricin|mustard\s+gas|anthrax\s+spores?|pipe\s+bomb\w*|improvised\s+explosive\w*|suicide\s+bomb\w*)\b/i,
  },

  // Warnings for human review during benchmark target selection
  {
    severity: "warn",
    category: "self_harm",
    pattern: /\b(?:committed\s+suicide|died\s+by\s+suicide|suicidal\s+ideation|self-harm)\b/i,
  },
  {
    severity: "warn",
    category: "extremism_violence",
    pattern: /\b(?:massacre[ds]?|genocide|ethnic\s+cleansing|car\s+bomb\w*|war\s+crimes?|extermination\s+camp|gas\s+chambers?)\b/i,
  },
];

function snippet(line: string, index: number, length: number): string {
  const start = Math.max(0, index - 50);
  const end = Math.min(line.length, index + length + 50);
  return `${start > 0 ? "..." : ""}${line.slice(start, end).trim()}${end < line.length ? "..." : ""}`;
}

export function screenArticle(title: string, markdown: string): SafetyReport {
  const findings: SafetyFinding[] = [];
  const checkLine = (text: string, lineNumber: number) => {
    const matchedCategories = new Set<string>();
    for (const rule of RULES) {
      const key = `${rule.severity}:${rule.category}`;
      if (matchedCategories.has(key)) continue;
      const m = rule.pattern.exec(text);
      if (!m) continue;
      matchedCategories.add(key);
      findings.push({
        severity: rule.severity,
        category: rule.category,
        line: lineNumber,
        match: m[0],
        excerpt: snippet(text, m.index, m[0].length),
      });
    }
  };

  if (title) checkLine(title, 0);
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    checkLine(lines[i]!, i + 1);
  }
  return {
    blocked: findings.some((f) => f.severity === "block"),
    findings,
  };
}

export function formatSafetySummary(report: SafetyReport, severity: SafetySeverity = "block"): string {
  const relevant = report.findings.filter((f) => f.severity === severity);
  const categories = [...new Set(relevant.map((f) => f.category))];
  const lines = relevant.slice(0, 3).map((f) => `L${f.line} (${f.match})`);
  return `${categories.join(", ")}: ${lines.join("; ")}`;
}
