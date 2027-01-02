/** Shared file references written in a message or brief. Only explicit file links trigger reads. */
const FILE_REFERENCE = /\[\[(org\/[^/\]\n]+\/files\/[^/\]\n]+)\]\]|\]\((org\/[^/)\s]+\/files\/[^/)\s]+)\)/g;

export function fileReferences(text: string): string[] {
  const paths: string[] = [];
  for (const [, path, href] of text.matchAll(FILE_REFERENCE)) {
    if (path) paths.push(path);
    if (href) {
      const decoded = decodedPath(href);
      if (decoded) paths.push(decoded);
    }
  }
  return paths;
}

function decodedPath(href: string): string | null {
  try {
    return decodeURIComponent(href);
  } catch {
    return null;
  }
}

/** A file name may itself contain a tag. */
export function withoutFileReferences(text: string): string {
  return text.replace(FILE_REFERENCE, " ");
}
