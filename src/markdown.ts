// What agents write for the Factory app, in the form T3 can show: videos, and links to shared documents.

// Fenced and inline code comes first, so that nothing inside it is touched.
const FENCED = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?<fence>(?<mark>[`~])\k<mark>{2,})[^\n`]*(?:\n(?![ \t>]*\k<fence>\k<mark>*[ \t]*\r?$)[^\n]*)*(?:\n[ \t>]*\k<fence>\k<mark>*[ \t]*\r?$)?/;
const INLINE = /(?<!`)(?<ticks>`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\k<ticks>(?!`)/;
// Its end only counts right after it: one further on can belong to something else, and the text before it would be lost.
const ATTRS = /(?:[^>"']|"[^"]*"|'[^']*')*/;
const VIDEO = new RegExp(String.raw`(?<video><video\b${ATTRS.source}>(?:(?:\s|<\/?source\b${ATTRS.source}>)*<\/video>)?)`);
const DOCUMENT = /(?<before>\]\(<?|\]:[ \t]*<?|\b(?:src|href)=["'])document:\/\/\/*/;
const CODE = new RegExp(`${FENCED.source}|${INLINE.source}`, 'gm');
const PARTS = new RegExp([FENCED, INLINE, VIDEO, DOCUMENT].map((part) => part.source).join('|'), 'gm');

/** `folder` is where the shared documents are; without one their links stay as they are. */
export function forT3(text: string, folder: () => string | undefined): string {
  const shared = text.includes('document://');
  if (!shared && !text.includes('<video')) return text;
  const docs = shared ? folder() : undefined;
  return text.replace(PARTS, (whole: string, ...more: unknown[]) => {
    const { video, before } = more.at(-1) as { video?: string; before?: string };
    if (video !== undefined) return playable(video, docs) ?? whole;
    return before === undefined || docs === undefined ? whole : `${before}${folderUrl(docs)}`;
  });
}

const folderUrl = (path: string): string =>
  `${path.split('/').map((name) => encodeURIComponent(name).replace(/[()']/g, (c) => `%${c.charCodeAt(0).toString(16)}`)).join('/')}/`;

/** T3 removes a video tag, and plays an image whose file is a video. */
function playable(tag: string, docs: string | undefined): string | undefined {
  const values = new Map<string, string>();
  for (const [, name, double, single] of tag.matchAll(/\s([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    if (!values.has(name!)) values.set(name!, (double ?? single)!.replaceAll('"', '&quot;'));
  }
  const src = values.get('src');
  if (src === undefined) return undefined;
  const label = values.get('label') ?? values.get('alt') ?? values.get('title') ?? 'Video';
  return `<img src="${docs === undefined ? src : src.replace(/^document:\/\/\/*/, () => folderUrl(docs))}" alt="${label}">`;
}

/** A link or a tag at the end that is not complete yet, or a video whose closing tag may follow. */
const UNFINISHED = /(?:\]\([^)\n]*|\]:[ \t]*\S*|<(?:[a-z]{0,5}|img\b[^>\n]*|video\b(?:[^>`]*|(?:[^>`]*[^>`/])?>(?:\s|<\/?source\b[^>]*>)*(?:<\/?[a-z]*|<source\b[^>]*)?)))$/;

/** The part of a text still being written that will not change. */
export function settled(text: string): string {
  const from = Math.max(0, text.length - 4000);
  const open = UNFINISHED.exec(text.slice(from));
  return open === null ? text : text.slice(0, from + open.index);
}

/** How much of a text still being written stands on its own: its whole lines, unless code or a tag can go on after them. */
export function closed(text: string): number {
  const end = text.lastIndexOf('\n') + 1;
  const head = text.slice(0, end);
  if (end === 0 || settled(head) !== head) return 0;
  const code = [...head.matchAll(CODE)].at(-1);
  if (code !== undefined && code.index + code[0].length === end) return 0;
  // A stray backtick can begin code that ends on a later line, but not after a blank one.
  const prose = head.replace(CODE, 'x');
  return prose.includes('`', prose.lastIndexOf('\n\n') + 1) ? 0 : end;
}
