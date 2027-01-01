const TRUNCATION_MARKER = "\n[truncated]";

/** Whether `byte` continues a UTF-8 character another byte started. */
function continuesCharacter(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/**
 * The text cut to `maxBytes` of UTF-8, the cut marked, and whether it was cut. A cut text ends on
 * a whole character before its marker: a character the cut falls inside is dropped.
 */
export function capBytes(text: string, maxBytes: number): [string, boolean] {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= maxBytes) {
    return [text, false];
  }
  const marker = Buffer.from(TRUNCATION_MARKER, "utf8");
  let end = Math.max(0, maxBytes - marker.length);
  while (end > 0 && continuesCharacter(encoded[end])) {
    end -= 1;
  }
  return [encoded.subarray(0, end).toString("utf8") + TRUNCATION_MARKER, true];
}

/** A size as a person reads it: in KB when it is a whole number of them, else in bytes. */
export function formatKilobytes(bytes: number): string {
  return bytes % 1024 === 0 ? `${bytes / 1024} KB` : `${bytes} bytes`;
}
