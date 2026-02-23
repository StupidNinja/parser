import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SearchResult {
  url: string;
  anchor: string;
  snippet: string;
}

interface ParsedSerp {
  results: SearchResult[];
  nextPageUrl: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip all HTML tags and decode common HTML entities from a raw HTML string. */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Wrap a CSV field in double-quotes, escaping inner double-quotes. */
function csvField(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/**
 * Extract organic result blocks from the HTML.
 * Each block starts at <div class="tF2Cxc" and ends when the anchor + snippet
 * pairing is complete.  We isolate blocks using the outer wrapper
 * <div class="MjjYud"> so URL / anchor / snippet always belong to the same
 * result and never cross-contaminate.
 */
function parseSerp(html: string): ParsedSerp {
  // ── 1. Extract individual result blocks ──────────────────────────────────
  //
  // Pattern: <div class="MjjYud"> … </div>
  // These top-level wrappers each contain exactly one organic result.
  // Because divs are nested we collect blocks by scanning for the class
  // and then walking the character stream to balance opening / closing tags.
  //
  const blocks: string[] = extractMjjYudBlocks(html);

  // ── 2. Parse each block for URL + anchor + snippet ───────────────────────

  // Link + anchor inside <a class="zReHs" href="URL"><h3 class="LC20lb...">ANCHOR
  const linkAnchorRe =
    /<a[^>]*class="[^"]*\bzReHs\b[^"]*"[^>]*href="([^"]+)"[^>]*>[\s\S]*?<h3[^>]*class="[^"]*\bLC20lb\b[^"]*"[^>]*>([\s\S]*?)<\/h3>/;

  // Snippet text inside <div class="VwiC3b...">
  const snippetRe =
    /<div[^>]*class="[^"]*\bVwiC3b\b[^"]*"[^>]*>([\s\S]*?)<\/div>/;

  const results: SearchResult[] = [];

  for (const block of blocks) {
    const linkMatch = linkAnchorRe.exec(block);
    if (!linkMatch) continue; // not an organic result (ad / PAA / etc.)

    const url = linkMatch[1]
      .trim()
      .replace(/&amp;/g, "&")
      .replace(/&#39;/g, "'");
    const anchor = stripHtml(linkMatch[2]);

    // Skip Google-internal redirect URLs (ads route through /aclk)
    if (url.startsWith("/aclk") || url.startsWith("https://www.google.com/aclk")) {
      continue;
    }

    const snippetMatch = snippetRe.exec(block);
    const snippet = snippetMatch ? stripHtml(snippetMatch[1]) : "";

    results.push({ url, anchor, snippet });
  }

  // ── 3. Next page URL ─────────────────────────────────────────────────────

  // Find the next-page link: <a ... href="..." id="pnnext" ...>
  // Use indexOf for efficiency on large single-line HTML — avoids catastrophic backtracking.
  let nextPageUrl: string | null = null;
  const pnnextIdx = html.indexOf('id="pnnext"');
  if (pnnextIdx !== -1) {
    const aTagStart = html.lastIndexOf("<a", pnnextIdx);
    const aTagEnd = html.indexOf(">", pnnextIdx);
    if (aTagStart !== -1 && aTagEnd !== -1) {
      const aTagAttrs = html.slice(aTagStart, aTagEnd + 1);
      const hrefMatch = /\bhref="([^"]+)"/.exec(aTagAttrs);
      if (hrefMatch) {
        const raw = hrefMatch[1].replace(/&amp;/g, "&").replace(/&#39;/g, "'");
        nextPageUrl = raw.startsWith("http") ? raw : `https://www.google.com${raw}`;
      }
    }
  }

  return { results, nextPageUrl };
}

/**
 * Walk the HTML string and collect the full text of every top-level
 * <div class="MjjYud"> block (including all nested HTML).
 *
 * A plain regex cannot balance nested tags, so we use a lightweight
 * character-by-character scanner just for <div> depth counting.
 */
function extractMjjYudBlocks(html: string): string[] {
  const blocks: string[] = [];
  // Find every start position of <div … class="…MjjYud…"
  const startRe = /<div[^>]*class="[^"]*\bMjjYud\b[^"]*"[^>]*>/g;
  let startMatch: RegExpExecArray | null;

  while ((startMatch = startRe.exec(html)) !== null) {
    const openTagStart = startMatch.index;
    const openTagEnd = openTagStart + startMatch[0].length;

    // Walk forward, counting <div> opens (+1) and </div> closes (-1).
    // We start with depth = 1 (the opening tag we just found).
    let depth = 1;
    let i = openTagEnd;

    while (i < html.length && depth > 0) {
      const nextOpen = html.indexOf("<div", i);
      const nextClose = html.indexOf("</div>", i);

      if (nextOpen !== -1 && (nextClose === -1 || nextOpen < nextClose)) {
        depth++;
        i = nextOpen + 4; // skip past "<div"
      } else if (nextClose !== -1) {
        depth--;
        i = nextClose + 6; // skip past "</div>"
      } else {
        break; // malformed — stop
      }
    }

    blocks.push(html.slice(openTagStart, i));
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// CSV serialisation
// ---------------------------------------------------------------------------

function buildCsv(parsed: ParsedSerp): string {
  const lines: string[] = [
    // Header row
    ["url", "anchor", "snippet"].map(csvField).join(","),
  ];

  for (const r of parsed.results) {
    lines.push([r.url, r.anchor, r.snippet].map(csvField).join(","));
  }

  // Append next-page URL as a trailing metadata row
  lines.push(["# next_page_url", parsed.nextPageUrl ?? ""].map(csvField).join(","));

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HTML_FILE = path.resolve(
  __dirname,
  "../test task/get taxi - Google-мен іздеу.htm"
);
const OUTPUT_DIR = path.resolve(__dirname, "../output");
const OUTPUT_FILE = path.join(OUTPUT_DIR, "results.csv");

function main(): void {
  console.log(`Reading HTML from:\n  ${HTML_FILE}\n`);

  if (!fs.existsSync(HTML_FILE)) {
    console.error("ERROR: HTML file not found at the path above.");
    process.exit(1);
  }

  const html = fs.readFileSync(HTML_FILE, "utf-8");
  console.log(`File size: ${(html.length / 1024).toFixed(1)} KB`);

  const parsed = parseSerp(html);

  console.log(`\nFound ${parsed.results.length} organic result(s):\n`);
  parsed.results.forEach((r, i) => {
    console.log(`  [${i + 1}] ${r.anchor}`);
    console.log(`       URL     : ${r.url}`);
    console.log(`       Snippet : ${r.snippet.slice(0, 80)}${r.snippet.length > 80 ? "…" : ""}`);
    console.log();
  });

  console.log(
    `Next page URL: ${parsed.nextPageUrl ?? "(not found)"}\n`
  );

  // Write CSV
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  const csv = buildCsv(parsed);
  // Write with UTF-8 BOM (\uFEFF) so Excel opens it correctly without needing an import wizard
  fs.writeFileSync(OUTPUT_FILE, "\uFEFF" + csv, "utf-8");
  console.log(`CSV saved to:\n  ${OUTPUT_FILE}`);
}

main();
