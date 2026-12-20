import { FileUp, PanelRight, SlidersHorizontal } from "lucide-react";
import { Button, Checkbox, IconButton, SearchField } from "@guildsrun/ui";
import type { FileItem } from "../../api/types/files";
import {
  grouping,
  columns,
  fileKind,
  isGroup,
  isSortKey,
  type Filters,
  type Sort,
  type Group,
} from "./fileView";
type Props = {
  group: Group;
  sort: Sort;
  filters: Filters;
  setGroup: (value: Group) => void;
  setSort: (value: Sort) => void;
  setFilters: (value: Filters) => void;
  listed: FileItem[];
  copy: { ownLabel: string; sharedLabel: string };
};
export function FileFilters({
  group,
  sort,
  filters,
  setGroup,
  setSort,
  setFilters,
  listed,
  copy,
}: Props) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs [&_select]:max-w-full [&_select]:rounded-md [&_select]:bg-well [&_select]:p-2">
      <select
        aria-label="Group by"
        value={group}
        onChange={(e) => {
          if (isGroup(e.target.value)) setGroup(e.target.value);
        }}
      >
        {Object.entries(grouping).map(([key, label]) => (
          <option key={key} value={key}>
            Group by {label.toLowerCase()}
          </option>
        ))}
      </select>
      <select
        aria-label="Sort by"
        value={sort.key}
        onChange={(e) => isSortKey(e.target.value) && setSort({ ...sort, key: e.target.value })}
      >
        {Object.entries(columns).map(([key, label]) => (
          <option key={key} value={key}>
            Sort by {label.toLowerCase()}
          </option>
        ))}
      </select>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => setSort({ ...sort, descending: !sort.descending })}
      >
        {sort.descending ? "Descending" : "Ascending"}
      </Button>
      <select
        aria-label="Location"
        value={filters.location}
        onChange={(e) => setFilters({ ...filters, location: e.target.value })}
      >
        <option value="">All locations</option>
        <option value="own">{copy.ownLabel}</option>
        <option value="shared">{copy.sharedLabel}</option>
      </select>
      <select
        aria-label="File type"
        value={filters.kind}
        onChange={(e) => setFilters({ ...filters, kind: e.target.value })}
      >
        <option value="">All types</option>
        {[...new Set(listed.map(fileKind))].sort().map((kind) => (
          <option key={kind}>{kind}</option>
        ))}
      </select>
      <select
        aria-label="Author"
        value={filters.author}
        onChange={(e) => setFilters({ ...filters, author: e.target.value })}
      >
        <option value="">All authors</option>
        {[...new Set(listed.map((item) => item.author))].sort().map((author) => (
          <option key={author}>{author}</option>
        ))}
      </select>
      <Checkbox
        label="Past 7 days"
        checked={filters.recent}
        onCheckedChange={(value) => setFilters({ ...filters, recent: value === true })}
      />
    </div>
  );
}

type SearchProps = {
  query: string;
  setQuery: (value: string) => void;
  filtered: boolean;
  filterOpen: boolean;
  setFilterOpen: (value: boolean) => void;
  wide: boolean;
  preview: boolean;
  setPreview: (value: boolean) => void;
  onUpload: () => void;
};
export function FileSearch({
  query,
  setQuery,
  filtered,
  filterOpen,
  setFilterOpen,
  wide,
  preview,
  setPreview,
  onUpload,
}: SearchProps) {
  return (
    <div className="flex items-center gap-2">
      <SearchField
        className="min-w-0 flex-1"
        tone="surface"
        label="Search files"
        placeholder="Search files…"
        value={query}
        onValueChange={setQuery}
      />
      <IconButton
        icon={SlidersHorizontal}
        variant={filtered || filterOpen ? "outline" : "ghost"}
        label="Filter and group files"
        aria-expanded={filterOpen}
        onClick={() => setFilterOpen(!filterOpen)}
      />
      {wide ? (
        <IconButton
          icon={PanelRight}
          variant="ghost"
          label={preview ? "Hide preview" : "Show preview"}
          onClick={() => setPreview(!preview)}
        />
      ) : null}
      <IconButton icon={FileUp} label="Upload a file" variant="surface" onClick={onUpload} />
    </div>
  );
}
