/** The checks every self-contained page (page.ts's shell, in analytics.ts and review-page.ts) must pass. */
/** Whatever in the page could make the browser fetch something. */
export function externalReferences(html: string): string[] {
  const patterns = [
    /\b(?:src|href|action|poster|srcset|data)\s*=\s*["']?\s*(?:https?:)?\/\//gi,
    /url\(\s*["']?\s*(?:https?:)?\/\//gi,
    /@import/gi,
    /\bfetch\s*\(/g,
    /\bimport\s*\(/g,
    /^\s*import\s/gm,
    /XMLHttpRequest|WebSocket|EventSource|sendBeacon/g,
    /<(?:link|img|iframe|object|embed|audio|video|source)\b/gi,
  ]
  return patterns.flatMap((re) => html.match(re) ?? [])
}

/**
 * Run the page's own script against a minimal document and return what it rendered.
 * `extra` adds members to that document, for a page script that needs more of it.
 */
export function runPage(html: string, extra: Record<string, unknown> = {}): string {
  const data = /<script type="application\/json" id="reviewkit-data">([\s\S]*?)<\/script>/.exec(html)![1]
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]
  const main = { innerHTML: '' }
  const document = { ...extra, getElementById: (id: string) => id === 'reviewkit-data' ? { textContent: data } : id === 'reviewkit-report' ? main : null }
  new Function('document', script)(document)
  return main.innerHTML
}
