// A file URI as a path with "/", also on Windows; null if it can't be one.
function pathOfFileUri(uri: string): string | null {
  try {
    const { protocol, host, pathname } = new URL(uri);
    if (protocol !== "file:" || /%2f/i.test(pathname)) return null;
    const path = decodeURIComponent(pathname);
    if (host && host !== "localhost") return `//${host}${path}`;
    // "/C:/photos" is on a Windows drive.
    return /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}

// A text/uri-list has one URI per line; lines starting with "#" are comments.
// Electron on Wayland runs the URIs together, so a line is also split before
// each "file://", which a file URI can't contain. Returns null unless every
// URI points to a file.
export function parseFileUriList(uriList: string): string[] | null {
  const uris = uriList
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .flatMap((line) => line.split(/(?=file:\/\/)/i));
  if (uris.length === 0) return null;

  const paths: string[] = [];
  for (const uri of uris) {
    const path = pathOfFileUri(uri);
    if (path === null) return null;
    paths.push(path);
  }
  return paths;
}

// Obsidian inserts the file:/// addresses a drop carries as text, or as a
// Markdown link, instead of copying the files, when the drop has no plain text
// or plain text other than the addresses. Otherwise it copies the files.
export function dropInsertsAddresses(uriList: string, plainText: string): boolean {
  if (!plainText) return true;
  const uris = uriList.toLowerCase();
  const text = plainText.toLowerCase();
  if (uris === text) return false;
  try {
    return decodeURIComponent(uris) !== text;
  } catch {
    return true;
  }
}

// The path inside the vault, or null for a file outside it.
export function vaultRelativePath(basePath: string, filePath: string): string | null {
  const folder = `${basePath.replace(/\\/g, "/").replace(/\/+$/, "")}/`;
  // Windows ignores case in paths.
  const isWindows = /^[a-z]:\//i.test(folder);
  const start = filePath.slice(0, folder.length);
  const isInside = isWindows
    ? start.toLowerCase() === folder.toLowerCase()
    : start === folder;
  return (isInside && filePath.slice(folder.length)) || null;
}
