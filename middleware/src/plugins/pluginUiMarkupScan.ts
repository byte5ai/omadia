/**
 * Ingest gate for how a plugin UI is built (ADR 0367).
 *
 * WHY. The host frames a plugin UI and themes it through role variables. Two
 * things defeat that and were found in shipped plugins: inline styles, whose
 * values never change with the host, and a page title of the plugin's own,
 * which doubles the title the host already shows above the frame. The
 * serving CSP (`style-src 'self'`, no `'unsafe-inline'`) makes inline styles
 * inert in the browser; this gate says so at upload, with file and line,
 * instead of leaving an author to find out from a console error.
 *
 * WHAT IT CHECKS
 *
 *   HTML (`ui/**\/*.html`):
 *     - a `style` attribute                      → 'inline-style'
 *     - a `<style>` element                      → 'style-element'
 *     - an `<h1>` element                        → 'page-title'
 *   Scripts (`ui/**\/*.{js,mjs}`):
 *     - `setAttribute('style', …)`                → 'inline-style'
 *
 * KNOWN LIMITS. A script can still set styles through the CSSOM
 * (`element.style.color = …`, React's `style` prop). The CSP does not block
 * that and a text scan cannot tell it apart from the framework code in the
 * same bundle (react-dom itself writes `node.style`), so it stays allowed and
 * is named in the vocabulary doc as a rule rather than a gate. A heading an
 * SPA renders at runtime is not checked either; only the static document is.
 */

export interface MarkupOffender {
  readonly file: string;
  readonly line: number;
  readonly token: string;
  readonly kind: 'inline-style' | 'style-element' | 'page-title';
}

export interface MarkupScanInputFile {
  readonly path: string;
  readonly content: string;
}

const MAX_OFFENDERS = 25;
const MAX_TOKEN_LENGTH = 60;

/** `style="…"`, `style='…'`, `style=…` as an attribute (preceded by space). */
const STYLE_ATTRIBUTE = /\sstyle\s*=/gi;
const STYLE_ELEMENT = /<style\b/gi;
const PAGE_TITLE = /<h1\b/gi;
const SET_STYLE_ATTRIBUTE = /setAttribute\(\s*["'`]style["'`]/g;

/** Strips `<!-- … -->` so a comment that mentions a rule does not trip it. */
function withoutComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
}

export function scanPluginUiMarkup(files: readonly MarkupScanInputFile[]): MarkupOffender[] {
  const offenders: MarkupOffender[] = [];
  for (const file of files) {
    const isHtml = /\.html?$/i.test(file.path);
    const text = isHtml ? withoutComments(file.content) : file.content;
    const patterns: Array<[RegExp, MarkupOffender['kind']]> = isHtml
      ? [
          [STYLE_ATTRIBUTE, 'inline-style'],
          [STYLE_ELEMENT, 'style-element'],
          [PAGE_TITLE, 'page-title'],
        ]
      : [[SET_STYLE_ATTRIBUTE, 'inline-style']];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      for (const [pattern, kind] of patterns) {
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(line)) !== null) {
          offenders.push({
            file: file.path,
            line: i + 1,
            token: line.slice(match.index, match.index + MAX_TOKEN_LENGTH).trim(),
            kind,
          });
          if (offenders.length >= MAX_OFFENDERS) return offenders;
        }
      }
    }
  }
  return offenders;
}

export function formatMarkupOffenders(offenders: readonly MarkupOffender[]): string {
  return offenders.map((o) => `  ${o.file}:${String(o.line)} — ${o.token} (${o.kind})`).join('\n');
}
