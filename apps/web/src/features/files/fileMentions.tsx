import { useMemo, useRef, useState } from "react";
import { toast, type FilePicker } from "@guildsrun/ui";
import { ApiError } from "../../api/client";
import { useFileSections, useUploadFile } from "../../api/queries/files";
import type { ReachSubject } from "../../api/types/access";
import { useIdentity } from "../../app/identity";
import { isUnreached, listedItems } from "../access/listedItems";
import { downloadLinkedFile } from "./download";
import { FilePreview } from "./FilePreview";

function recentIds(key: string) {
  try {
    return localStorage.getItem(key)?.split(",") ?? [];
  } catch {
    return [];
  }
}

/** Only fetch the list once the operator requests a file. Access comes from the current page. */
export function useFilePicker(page: ReachSubject): FilePicker {
  const { org, user } = useIdentity();
  const key = "guilds-recent-files:" + org.id + ":" + user.id;
  const [enabled, setEnabled] = useState(false);
  const [recent, setRecent] = useState(() => recentIds(key));
  const list = useFileSections(page, enabled);
  const items = useMemo(() => {
    if (!list.data) return [];
    const rank = (id: string) => (recent.includes(id) ? recent.indexOf(id) : recent.length);
    return listedItems(list.data)
      .filter((item) => !isUnreached(item))
      .sort((a, b) => rank(a.id) - rank(b.id) || b.updated_at.localeCompare(a.updated_at))
      .map((item) => ({
        id: item.id,
        name: item.name,
        description: (item.viewer_mode === "some" ? "Some agents · " : "") + item.description,
        path: item.display_path,
        thumbnail: <FilePreview item={item} thumbnail />,
      }));
  }, [list.data, recent]);
  return {
    items,
    onSearch: () => setEnabled(true),
    onOpen: downloadLinkedFile,
    onPick(file) {
      const picked = items.find((item) => item.path === file.path);
      if (!picked) return;
      const next = [picked.id, ...recent.filter((id) => id !== picked.id)].slice(0, 20);
      setRecent(next);
      try {
        localStorage.setItem(key, next.join(","));
      } catch {
        return false;
      }
    },
    ...(list.isError
      ? { status: "Couldn’t load files" }
      : list.isPending
        ? { status: "Loading files…" }
        : {}),
  };
}

/** Always create a new file, including for repeated clipboard names. */
async function uploadImage(
  file: File,
  guildId: string,
  upload: ReturnType<typeof useUploadFile>["mutateAsync"],
) {
  const store = (image: File) =>
    upload({
      file: image,
      description: "Shared image · " + file.name,
      access: { type: "guild", id: guildId, mode: "read" },
      homeGuildId: guildId,
      expectedVersion: 0,
    });
  const name = file.name.replace(/[[\]@]/g, "_");
  const image = name === file.name ? file : new File([file], name, { type: file.type });
  try {
    return await store(image);
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 409)) throw error;
    const unique = crypto.randomUUID().slice(0, 8) + "-" + name.slice(-246);
    return await store(new File([file], unique, { type: file.type }));
  }
}

/** A retry after a refused post reuses the images already shared by this draft. */
export function useGuildImages(guildId: string) {
  const upload = useUploadFile();
  const saved = useRef(new WeakMap<File, { guildId: string; path: string }>());
  async function share(file: File) {
    const known = saved.current.get(file);
    if (known?.guildId === guildId) return known.path;
    const stored = await uploadImage(file, guildId, upload.mutateAsync);
    saved.current.set(file, { guildId, path: stored.display_path });
    return stored.display_path;
  }
  async function withImages(text: string, files: File[]) {
    const parts = [text.trim()];
    try {
      for (const file of files) parts.push("[[" + (await share(file)) + "]]");
    } catch (error) {
      toast({
        kind: "error",
        title: "Couldn't share the image",
        description: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    return parts.filter(Boolean).join("\n\n");
  }
  return { withImages, uploading: upload.isPending };
}
