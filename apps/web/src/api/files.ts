import { ApiError, readApiFailure } from "./client";
import { requestId } from "./clientLog";
import { identityHeaders } from "./session";
import type { FileUpload, StoredFile } from "./types/files";
import { hasFields, isNumber, isJsonObject, isString } from "./wire";

/** Where every upload goes: the organisation holds every shared file. */
const uploadPath = "/api/org/files";

/**
 * Stores a file's bytes in the organisation with its description, its access list starting with
 * the upload's row and its home the upload's guild; a file of the same name is replaced when the
 * upload's expected version allows.
 */
export async function uploadFile(upload: FileUpload): Promise<StoredFile> {
  const { file, description, access, homeGuildId, expectedVersion } = upload;
  const response = await fetch(uploadPath, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "X-Request-Id": requestId(),
      ...identityHeaders(),
      "Content-Type": "application/octet-stream",
      "X-Filename": encodeURIComponent(file.name),
      "X-Description": encodeURIComponent(description),
      ...(file.type ? { "X-Mime": file.type } : {}),
      "X-Access-Type": access.type,
      "X-Access-Id": access.id,
      "X-Access-Mode": access.mode,
      ...(homeGuildId !== undefined ? { "X-Home-Guild": homeGuildId } : {}),
      ...(expectedVersion !== undefined ? { "X-Expected-Version": String(expectedVersion) } : {}),
    },
    credentials: "same-origin",
    body: file,
  });
  if (!response.ok) {
    throw await readApiFailure("POST", uploadPath, response);
  }
  const reply: unknown = await response.json();
  if (!isStoredFile(reply)) {
    throw new ApiError(response.status, "The server's reply is not a stored file.");
  }
  return reply;
}

/** Whether a reply is a stored file. */
export function isStoredFile(value: unknown): value is StoredFile {
  return (
    isJsonObject(value) &&
    hasFields(
      value,
      ["id", "display_path", "name", "description", "mime", "author", "updated_at"],
      isString,
    ) &&
    hasFields(value, ["bytes", "version"], isNumber) &&
    (value.access === undefined || value.access === "read" || value.access === "write")
  );
}

/** Fetches a file's bytes as the operator and hands them to the browser to save under its name. */
export async function downloadFile(id: string, name: string): Promise<void> {
  await downloadPath(`/api/files/${encodeURIComponent(id)}`, name);
}

/** Fetches what an API path serves as the operator and hands its bytes to the browser to save as `name`. */
export async function downloadPath(path: string, name: string): Promise<void> {
  saveBlob(await fetchBytes(path), name);
}

/** Fetch a shared file under the current operator identity. */
export function fileBlob(id: string, signal?: AbortSignal) {
  return fetchBytes(`/api/files/${encodeURIComponent(id)}`, signal);
}

async function fetchBytes(path: string, signal?: AbortSignal) {
  const response = await fetch(path, {
    signal: signal ?? null,
    headers: { Accept: "application/json", "X-Request-Id": requestId(), ...identityHeaders() },
    credentials: "same-origin",
  });
  if (!response.ok) {
    throw await readApiFailure("GET", path, response);
  }
  return response.blob();
}

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
