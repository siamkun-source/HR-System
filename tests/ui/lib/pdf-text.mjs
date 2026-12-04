// Minimal reader for the PDFs Chromium prints (tests only): page size, embedded font names and the text, decoded
// through each font's ToUnicode map, so a test can check that Thai text is really in the file as Thai characters.
// Not a general PDF parser: it handles what Skia writes (Flate streams, Type0 fonts with Identity-H 2-byte codes).
import { inflateSync } from 'node:zlib';

/** @param {Buffer} buf */
export function readPdf(buf) {
  const src = buf.toString('latin1');
  const objects = new Map(); // object number → { dict, stream }
  const re = /(\d+) 0 obj\s*([\s\S]*?)endobj/g;
  for (let m; (m = re.exec(src));) {
    const body = m[2];
    const s = body.indexOf('stream');
    let stream = null;
    let dict = body;
    if (s >= 0) {
      dict = body.slice(0, s);
      let start = m.index + m[0].indexOf(body) + s + 'stream'.length;
      if (src[start] === '\r') start++;
      if (src[start] === '\n') start++;
      const end = src.indexOf('endstream', start);
      const raw = buf.subarray(start, end);
      try {
        stream = /\/FlateDecode/.test(dict) ? inflateSync(raw).toString('latin1') : raw.toString('latin1');
      } catch {
        stream = null;
      }
    }
    objects.set(Number(m[1]), { dict, stream });
  }

  // ToUnicode maps of the fonts, reached from the resource names (/F1 12 0 R) used by the content streams
  const cmapOf = (obj) => {
    const map = new Map();
    const text = objects.get(obj)?.stream ?? '';
    const utf16 = (hex) => String.fromCharCode(...(hex.match(/.{4}/g) ?? []).map((x) => parseInt(x, 16)));
    for (const block of text.match(/beginbfchar([\s\S]*?)endbfchar/g) ?? []) {
      for (const [, k, v] of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) map.set(parseInt(k, 16), utf16(v));
    }
    for (const block of text.match(/beginbfrange([\s\S]*?)endbfrange/g) ?? []) {
      for (const [, a, b, v] of block.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
        for (let c = parseInt(a, 16), u = parseInt(v, 16); c <= parseInt(b, 16); c++, u++) map.set(c, String.fromCharCode(u));
      }
    }
    return map;
  };
  const fonts = new Map(); // resource name → ToUnicode map
  const fontNames = new Set();
  for (const [, { dict }] of objects) {
    const base = /\/BaseFont\s*\/([^\s/<>[\]]+)/.exec(dict);
    if (base && /\/Type\s*\/Font/.test(dict)) fontNames.add(base[1].replace(/^[A-Z]{6}\+/, ''));
    const res = /\/Font\s*<<([\s\S]*?)>>/.exec(dict);
    if (!res) continue;
    for (const [, name, num] of res[1].matchAll(/\/([^\s/]+)\s+(\d+) 0 R/g)) {
      const fdict = objects.get(Number(num))?.dict ?? '';
      const tu = /\/ToUnicode\s+(\d+) 0 R/.exec(fdict);
      if (tu) fonts.set(name, cmapOf(Number(tu[1])));
    }
  }

  // text of every content stream: Tf selects the font, Tj / TJ show 2-byte glyph codes
  let text = '';
  for (const [, { dict, stream }] of objects) {
    if (!stream || /\/Type\s*\/(XObject|Font|Metadata)|\/Subtype/.test(dict) || !/\b(Tj|TJ)\b/.test(stream)) continue;
    let cmap = null;
    const ops = /\/([^\s/]+)\s+[\d.]+\s+Tf|\[((?:[^\]\\]|\\.)*)\]\s*TJ|<([0-9A-Fa-f]*)>\s*Tj|\bET\b/g;
    for (let m; (m = ops.exec(stream));) {
      if (m[1]) cmap = fonts.get(m[1]) ?? null;
      else if (m[0] === 'ET') text += '\n';
      else {
        const hexes = m[2] !== undefined ? [...m[2].matchAll(/<([0-9A-Fa-f]*)>/g)].map((x) => x[1]) : [m[3]];
        for (const hx of hexes) for (const code of hx.match(/.{4}/g) ?? []) text += cmap?.get(parseInt(code, 16)) ?? '';
      }
    }
  }
  const box = /\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/.exec(src);
  const pages = (src.match(/\/Type\s*\/Page\b/g) ?? []).length;
  return { text, fonts: [...fontNames], pages, size: box ? { width: Number(box[3]) - Number(box[1]), height: Number(box[4]) - Number(box[2]) } : null };
}
