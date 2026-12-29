// Resolve a repository-relative URI exactly once. Only the resulting path
// components reach the native editor, which checks every directory descriptor.
export function localPath(document: string, raw: string) {
  if (!raw || raw.length > 4096 || raw.includes("?")) return;
  let path: string;
  try { path = decodeURIComponent(raw.split("#", 1)[0]); } catch { return; }
  if (!path || /[:\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(path)) return;
  const parts = document.split("/");
  parts.pop();
  for (const part of path.split("/")) {
    if (!part) return;
    if (part === "..") {
      if (parts.pop() === undefined) return;
    } else if (part !== ".") parts.push(part);
  }
  if (parts.length <= 64 && !/(?:^|\/)\.{1,2}$/.test(path)) return parts.join("/");
}

export function webLink(raw: string) {
  if (raw.length > 4096 || !/^https?:\/\/[^/\\]/i.test(raw) || /[\s\\\p{Cc}]/u.test(raw)) return;
  const authority = raw.slice(raw.indexOf("://") + 3).split(/[/?#]/, 1)[0];
  if (authority.includes("@")) return;
  try {
    const url = new URL(raw);
    if (url.hostname && !url.username && !url.password) return url.href;
  } catch { /* Invalid links remain literal. */ }
}
