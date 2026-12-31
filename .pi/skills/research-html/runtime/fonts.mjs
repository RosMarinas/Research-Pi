import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Use the installed CJK families in research.css by default. An author can
// supply prebuilt Research Han Sans shards for a portable document.
export function inlineFonts(source) {
  const root = new URL('./fonts/', import.meta.url);
  const faces = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));
  const decoded = source.replace(/&#(x[0-9a-f]+|\d+);/gi, (text, number) => {
    const cp = number[0].toLowerCase() === 'x' ? parseInt(number.slice(1), 16) : Number(number);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : text;
  });
  const points = [...new Set([...decoded].map((c) => c.codePointAt(0)))];
  const css = [];
  const cacheDir = process.env.RESEARCH_PI_FONT_CACHE_DIR || join(homedir(), '.cache', 'research-pi', 'fonts');

  for (const face of faces) {
    if (face.range) {
      const ranges = face.range.split(',').map((range) => {
        const [start, end = start] = range.slice(2).split('-');
        return [parseInt(start, 16), parseInt(end, 16)];
      });
      if (!points.some((cp) => ranges.some(([start, end]) => cp >= start && cp <= end))) continue;
    }
    let fontPath = fileURLToPath(new URL(face.file, root));
    if (face.family === 'Research Han Sans' && !existsSync(fontPath)) {
      fontPath = join(cacheDir, face.file);
      if (!existsSync(fontPath)) continue;
    }
    const data = readFileSync(fontPath).toString('base64');
    css.push(
      `@font-face{font-family:"${face.family}";font-style:normal;font-weight:${face.weight};font-display:swap;src:url(data:font/woff2;base64,${data}) format("woff2");${face.range ? `unicode-range:${face.range};` : ''}}`,
    );
  }

  const notices = ['source-han-sans-OFL.txt', 'inter-OFL.txt', 'JetBrainsMono-OFL.txt']
    .map((file) => {
      const p = fileURLToPath(new URL(file, root));
      return existsSync(p) ? readFileSync(p, 'utf8') : '';
    })
    .filter(Boolean)
    .join('\n\n');
  return `/* Bundled font licenses\n${notices.replaceAll('*/', '* /')}\n*/\n${css.join('\n')}`;
}
