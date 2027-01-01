const BEARER = /\b(Bearer)([ \t]+)((?:[A-Za-z0-9_~+/=-]|\.(?=[A-Za-z0-9_~+/=-])){8,})/gi;

/** Distinguishes real opaque/JWT/API tokens from plain English words after "Bearer" (e.g. "Bearer authentication"). */
const looksLikeToken = (value: string): boolean =>
  /[\d_./+=~-]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value.slice(1)));

let activeKey = '';

/** Registers the key in use so `redact(text)` hides it everywhere, whatever it looks like. */
export function setRedactedKey(key: string): void {
  activeKey = key;
}

/** Hides Factory keys, Bearer tokens, and the key in use whatever it looks like, in text that is shown or logged. */
export function redact(text: string, key = ''): string {
  let hidden = text;
  if (key !== '') hidden = hidden.replaceAll(key, '[key]');
  if (activeKey !== '' && activeKey !== key) hidden = hidden.replaceAll(activeKey, '[key]');
  hidden = hidden.replace(/\bfk-[\w-]{8,}/g, '[key]');
  return hidden.replace(BEARER, (match, scheme: string, space: string, value: string) =>
    looksLikeToken(value) ? `${scheme}${space}[token]` : match,
  );
}
