import { ArrowDown, ArrowUp } from "lucide-react";
import { Checkbox, Icon, cn } from "@guildsrun/ui";
import type { FileItem } from "../../api/types/files";
import { formatSize, relativeTime } from "../../app/format";
import { isUnreached } from "../access/listedItems";
import { fileMeta } from "./fileList";
import { columns, type Sort } from "./fileView";
import { FilePreview } from "./FilePreview";

const sortKeys: Sort["key"][] = ["name", "bytes", "author", "updated_at"];
const widths = {
  name: "min-w-0 flex-1",
  bytes: "hidden @sm:block w-20",
  author: "hidden @2xl:block w-28",
  updated_at: "hidden @lg:block w-24",
};

type HeaderProps = {
  sort: Sort;
  onSort: (sort: Sort) => void;
  count: number;
  selected: number;
  onAll: () => void;
};
export function FileHeader({ sort, onSort, count, selected, onAll }: HeaderProps) {
  return (
    <div className="flex items-center gap-3 border-b border-line px-2 pb-2 text-xs text-muted">
      <Checkbox
        aria-label="Select all visible files"
        disabled={!count}
        checked={selected === 0 ? false : selected === count ? true : "indeterminate"}
        onCheckedChange={onAll}
      />
      {sortKeys.map((key) => (
        <button
          key={key}
          type="button"
          className={cn(
            widths[key],
            "cursor-pointer text-left hover:text-fg",
            sort.key === key && "text-fg",
          )}
          onClick={() =>
            onSort({
              key,
              descending:
                key === sort.key ? !sort.descending : key === "updated_at" || key === "bytes",
            })
          }
        >
          {columns[key]}
          {sort.key === key ? (
            <Icon icon={sort.descending ? ArrowDown : ArrowUp} size={14} className="ml-1 inline" />
          ) : null}
        </button>
      ))}
    </div>
  );
}

type RowProps = {
  item: FileItem;
  home: string | null;
  selected: boolean;
  current: boolean;
  onPick: () => void;
  onToggle: (range: boolean) => void;
};
export function FileRow({ item, home, selected, current, onPick, onToggle }: RowProps) {
  const dot = item.name.lastIndexOf(".");
  const split = dot > 0 && item.name.length - dot <= 12 ? dot : item.name.length;
  const when = relativeTime(item.updated_at);
  const unreachable = isUnreached(item);
  return (
    <div
      className={cn(
        "flex items-center gap-3 rounded-lg px-2 hover:bg-well",
        current && "bg-well",
        selected && "bg-signal/10 ring-1 ring-inset ring-signal/40",
      )}
    >
      <Checkbox
        aria-label={`Select ${item.name}`}
        checked={selected}
        onClick={(e) => onToggle(e.shiftKey)}
      />
      <button
        type="button"
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer select-none items-center gap-3 py-2 text-left text-xs text-muted",
          unreachable && "opacity-60",
        )}
        title={[
          item.name,
          item.description,
          fileMeta(item, when),
          unreachable ? "Open access list" : "",
        ]
          .filter(Boolean)
          .join("\n")}
        onClick={(e) => (e.shiftKey || e.ctrlKey || e.metaKey ? onToggle(e.shiftKey) : onPick())}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <FilePreview key={item.version} item={item} thumbnail />
          <span className="min-w-0">
            <span className="flex text-sm font-medium text-fg">
              <span className="truncate">{item.name.slice(0, split)}</span>
              <span className="shrink-0">{item.name.slice(split)}</span>
            </span>
            <span className="block truncate">
              {unreachable ? "No access · " : null}
              {home ? `${home} · ` : null}
              {item.description}
            </span>
          </span>
        </span>
        <span className={widths.bytes}>{formatSize(item.bytes)}</span>
        <span className={cn(widths.author, "truncate")}>{item.author}</span>
        <span className={cn(widths.updated_at, "truncate")}>{when}</span>
      </button>
    </div>
  );
}
