import type { FileItem } from "../../api/types/files";
import type { ItemSections } from "../../api/types/access";
import { listedItems } from "../access/listedItems";

export const columns = { name: "Name", bytes: "Size", author: "Author", updated_at: "Modified" };
export type Sort = { key: keyof typeof columns; descending: boolean };
export const grouping = { home: "Location", kind: "Type", author: "Author", date: "Date modified" };
export type Group = keyof typeof grouping;

export function isGroup(key: string): key is Group {
  return Object.hasOwn(grouping, key);
}
export function isSortKey(key: string): key is Sort["key"] {
  return Object.hasOwn(columns, key);
}

const formats = [
  { kind: "Images", mime: /^image\//, name: /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i },
  { kind: "Audio", mime: /^audio\//, name: /\.(mp3|wav|m4a|flac)$/i },
  { kind: "Video", mime: /^video\//, name: /\.(mp4|mov|webm)$/i },
  { kind: "PDF", mime: /^application\/pdf$/, name: /\.pdf$/i },
  { kind: "CSV", mime: /^text\/csv$/, name: /\.csv$/i },
  {
    kind: "Text",
    mime: /^text\/|json|xml|javascript/,
    name: /\.(txt|md|log|ts|tsx|js|py|json|yaml|yml|sql|css|html|xml)$/i,
  },
] as const;

export function fileKind({ mime, name }: FileItem) {
  const type = mime.toLowerCase().split(";")[0] ?? "";
  return (
    formats.find((format) => format.mime.test(type) || format.name.test(name))?.kind ?? "Other"
  );
}

export type Filters = { kind: string; author: string; location: string; recent: boolean };
export const allFiles: Filters = { kind: "", author: "", location: "", recent: false };
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

type ViewOptions = { filters: Filters; group: Group; sort: Sort };
export function groupFiles(
  sections: ItemSections<FileItem>,
  { filters, group, sort }: ViewOptions,
  now: number,
) {
  const own = new Set(sections.own);
  const recent = now - 7 * 86400000;
  const rows = listedItems(sections).filter(
    (item) =>
      (!filters.kind || fileKind(item) === filters.kind) &&
      (!filters.author || item.author === filters.author) &&
      (!filters.location || filters.location === (own.has(item) ? "own" : "shared")) &&
      (!filters.recent || Date.parse(item.updated_at) >= recent),
  );
  rows.sort((a, b) => {
    const key = sort.key;
    const cmp =
      key === "bytes"
        ? a.bytes - b.bytes
        : key === "updated_at"
          ? Date.parse(a.updated_at) - Date.parse(b.updated_at)
          : collator.compare(a[key], b[key]);
    return (sort.descending ? -cmp : cmp) || collator.compare(a.name, b.name);
  });
  const groups = Map.groupBy(rows, (item) => {
    switch (group) {
      case "home":
        return own.has(item) ? "own" : "shared";
      case "author":
        return item.author;
      case "kind":
        return fileKind(item);
      case "date": {
        const age = now - Date.parse(item.updated_at);
        return age < 86400000
          ? "Past 24 hours"
          : age < 7 * 86400000
            ? "Past week"
            : age < 30 * 86400000
              ? "Past month"
              : "Older";
      }
    }
  });
  const order =
    group === "home"
      ? ["own", "shared"]
      : group === "date"
        ? ["Past 24 hours", "Past week", "Past month", "Older"]
        : null;
  return [...groups].sort(([a], [b]) =>
    order ? order.indexOf(a) - order.indexOf(b) : collator.compare(a, b),
  );
}

export function selectRange(
  rows: FileItem[],
  ids: ReadonlySet<string>,
  anchor: string | null,
  end: string,
) {
  const first = rows.findIndex((item) => item.id === anchor);
  const last = rows.findIndex((item) => item.id === end);
  if (first < 0 || last < 0) return new Set([...ids, end]);
  return new Set([
    ...ids,
    ...rows.slice(Math.min(first, last), Math.max(first, last) + 1).map((item) => item.id),
  ]);
}
