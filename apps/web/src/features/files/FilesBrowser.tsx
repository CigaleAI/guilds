import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileFilters, FileSearch } from "./FileFilters";
import { ArrowLeft, Download, Paperclip, ShieldCheck, Trash2 } from "lucide-react";
import { FileHeader, FileRow } from "./FileRows";
import { FilePreview } from "./FilePreview";
import { allFiles, groupFiles, selectRange, type Group, type Sort } from "./fileView";
import { useRef, useState, type FormEvent } from "react";
import {
  deleteFile,
  fileKeys,
  useDeleteFile,
  useFileSections,
  useUploadFile,
} from "../../api/queries/files";
import type { AccessRow, ItemSections, ReachSubject } from "../../api/types/access";
import type { FileItem, StoredFile } from "../../api/types/files";
import { formatSize, relativeTime } from "../../app/format";
import { useIdentity } from "../../app/identity";
import { useMediaQuery, visiblePanes, wideScreen } from "../../app/media";
import {
  Banner,
  Button,
  ConfirmDialog,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  EmptyState,
  Icon,
  IconButton,
  ModeTag,
  SectionList,
  SkeletonRows,
  TextField,
  cn,
  toast,
} from "@guildsrun/ui";
import { AccessListDialog } from "../access/AccessListDialog";
import { HomeGuildField } from "../access/HomeGuildField";
import { homeLabel, isUnreached, listedItems, type OpenItem } from "../access/listedItems";
import { sectionCopy } from "../access/sectionCopy";
import { StartingAccessField } from "../access/StartingAccessField";
import { UnlistedItem } from "../access/UnlistedItem";
import { useOpenItem } from "../access/useOpenItem";
import { LatestChange, type OpenChangeStep } from "../notes/LatestChange";
import {
  deleteFilesInTurn,
  fileDeletionFailureToast,
  type FileDeletionOutcome,
} from "./deleteFiles";
import { attemptFileDownload, downloadSelection } from "./download";
import {
  filesInSelection,
  searchFiles,
  uploadExpectedVersion,
  uploadFailure,
  uploadProblem,
} from "./fileList";

type FilesBrowserProps = {
  /** The guild's or agent's page whose files the browser lists; a file uploaded from it starts with a row for it. */
  page: ReachSubject;
  /** The page's guild, or the agent's: a file uploaded from the page is homed in it. */
  guildId: string;
  /** Opens the run step that changed a file; by default the run opens in its agent's chat. */
  onOpenStep?: OpenChangeStep;
  /** A file to open first, by display path, in either section. */
  initialPath?: string | undefined;
};

const noFiles: ItemSections<FileItem> = { own: [], shared: [] };

const fileAccessIntro = "Who reads and writes this file.";

/**
 * A guild's or an agent's files grouped by location, author, type or date,
 * beside the open file with its facts and actions. A greyed file, which no row reaches for the
 * page, opens its access list.
 */
export function FilesBrowser({ page, guildId, onOpenStep, initialPath }: FilesBrowserProps) {
  const wide = useMediaQuery(wideScreen);
  const list = useFileSections(page);
  const [listOpen, setListOpen] = useState(!initialPath);
  const [query, setQuery] = useState("");
  const [uploading, setUploading] = useState(false);
  const [accessItem, setAccessItem] = useState<FileItem | null>(null);
  const [selectionIds, setSelectionIds] = useState<ReadonlySet<string>>(new Set());

  const { data: sections = noFiles } = list;
  const listed = listedItems(sections);
  const [sort, setSort] = useState<Sort>({ key: "updated_at", descending: true });
  const [group, setGroup] = useState<Group>("home");
  const [filters, setFilters] = useState(allFiles);
  const [filterOpen, setFilterOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [preview, setPreview] = useState(true);

  const anchor = useRef<string | null>(null);
  const groups = groupFiles(
    searchFiles(sections, query),
    { filters, group, sort },
    list.dataUpdatedAt,
  );
  const rows = groups.flatMap(([label, files]) => (collapsed.has(label) ? [] : files));
  const shown = { own: rows, shared: [] };
  const copy = sectionCopy("file", page.type);
  const shared = new Set(sections.shared);
  const filtered = Object.values(filters).some(Boolean);
  const toggleAll = () =>
    setSelectionIds(new Set(selection.length === rows.length ? [] : rows.map((item) => item.id)));
  const selection = filesInSelection(shown, selectionIds);
  if (selection.length !== selectionIds.size)
    setSelectionIds(new Set(selection.map((item) => item.id)));
  const { opened, open, choose } = useOpenItem(sections, initialPath);
  const panes = visiblePanes(wide, listOpen, opened.state !== "none");
  const showList = () => setListOpen(true);
  const pickFile = (path: string) => {
    choose(path);
    setPreview(true);
    setListOpen(false);
  };
  const toggleSelection = (item: FileItem, range: boolean) => {
    if (range && anchor.current && rows.some((row) => row.id === anchor.current)) {
      setSelectionIds(selectRange(rows, selectionIds, anchor.current, item.id));
      return;
    }
    anchor.current = item.id;
    setSelectionIds((ids) => {
      const next = new Set(ids);
      if (!next.delete(item.id)) next.add(item.id);
      return next;
    });
  };
  const settleDeletion = ({ deleted }: FileDeletionOutcome) => {
    const deletedIds = new Set(deleted.map((item) => item.id));
    setSelectionIds((ids) => new Set([...ids].filter((id) => !deletedIds.has(id))));
    if (open && deletedIds.has(open.id)) {
      choose(undefined);
      setListOpen(true);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row min-w-0">
      <aside
        tabIndex={0}
        aria-label="Files"
        onKeyDown={(e) => {
          if (
            (e.target instanceof Element && e.target.matches("input,select,textarea")) ||
            !(e.target instanceof Node) ||
            !e.currentTarget.contains(e.target)
          )
            return;
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
            e.preventDefault();
            setSelectionIds(new Set(rows.map((item) => item.id)));
          }
          if (e.key === "Escape") setSelectionIds(new Set());
        }}
        className={cn(
          "@container min-w-0 min-h-0 flex-col gap-3 p-4",
          panes.list ? "flex flex-1" : "hidden",
        )}
      >
        <FileSearch
          query={query}
          setQuery={setQuery}
          filtered={filtered}
          filterOpen={filterOpen}
          setFilterOpen={setFilterOpen}
          wide={wide}
          preview={preview}
          setPreview={setPreview}
          onUpload={() => setUploading(true)}
        />
        {filterOpen ? (
          <FileFilters
            group={group}
            sort={sort}
            filters={filters}
            setGroup={(value) => {
              setGroup(value);
              setCollapsed(new Set());
            }}
            setSort={setSort}
            setFilters={setFilters}
            listed={listed}
            copy={copy}
          />
        ) : null}
        {filtered ? (
          <Button
            size="xs"
            variant="ghost"
            className="self-start"
            onClick={() => setFilters(allFiles)}
          >
            Clear filters
          </Button>
        ) : null}
        <FileSelectionBar
          selection={selection}
          onClear={() => setSelectionIds(new Set())}
          onDeletionSettled={settleDeletion}
        />
        <FileHeader
          count={rows.length}
          selected={selection.length}
          onAll={toggleAll}
          sort={sort}
          onSort={setSort}
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <FileResults list={list} empty={groups.length === 0} noMatch={copy.noMatch}>
            {groups.map(([label, items]) => (
              <SectionList
                className="mb-3"
                key={group + label}
                label={
                  group === "home" ? (label === "own" ? copy.ownLabel : copy.sharedLabel) : label
                }
                count={items.length}
                open={!collapsed.has(label)}
                onOpenChange={(value) => {
                  const next = new Set(collapsed);
                  if (value) next.delete(label);
                  else next.add(label);
                  setCollapsed(next);
                }}
              >
                {items.map((item) => (
                  <FileRow
                    key={item.id}
                    item={item}
                    home={shared.has(item) ? homeLabel(item) : null}
                    current={item.id === open?.id}
                    selected={selectionIds.has(item.id)}
                    onToggle={(range) => toggleSelection(item, range)}
                    onPick={() => {
                      anchor.current = item.id;
                      if (isUnreached(item)) setAccessItem(item);
                      else pickFile(item.display_path);
                    }}
                  />
                ))}
              </SectionList>
            ))}
          </FileResults>
        </div>
      </aside>

      {panes.item ? (
        <PreviewPanel
          wide={wide}
          preview={preview}
          opened={opened}
          loaded={list.isSuccess}
          listed={listed.length > 0}
          guildId={guildId}
          onOpenStep={onOpenStep}
          onAccess={setAccessItem}
          onBack={showList}
          onUpload={() => setUploading(true)}
          onDeleted={() => {
            choose(undefined);
            setListOpen(true);
          }}
        />
      ) : null}

      {accessItem ? (
        <AccessListDialog
          target={{ kind: "file", id: accessItem.id }}
          name={accessItem.name}
          intro={fileAccessIntro}
          onClose={() => setAccessItem(null)}
        />
      ) : null}
      <UploadDialog
        open={uploading}
        onOpenChange={setUploading}
        page={page}
        guildId={guildId}
        listed={listed}
        onUploaded={(file) => pickFile(file.display_path)}
      />
    </div>
  );
}

type ResultsProps = {
  list: ReturnType<typeof useFileSections>;
  empty: boolean;
  noMatch: string;
  children: React.ReactNode;
};
function FileResults({ list, empty, noMatch, children }: ResultsProps) {
  if (list.isPending) return <SkeletonRows rows={5} label="Loading files" />;
  if (list.isError)
    return <Banner tone="error" title="Couldn't load the files" meta={list.error.message} />;
  if (empty)
    return (
      <p className="p-3 text-sm text-muted">
        {list.data.own.length || list.data.shared.length ? noMatch : "No files yet"}
      </p>
    );
  return children;
}

type PreviewPanelProps = Pick<FileViewProps, "guildId" | "onOpenStep" | "onBack" | "onDeleted"> & {
  wide: boolean;
  preview: boolean;
  opened: OpenItem<FileItem>;
  loaded: boolean;
  listed: boolean;
  onAccess: (item: FileItem) => void;
  onUpload: () => void;
};
function PreviewPanel({
  wide,
  preview,
  opened,
  loaded,
  listed,
  guildId,
  onOpenStep,
  onAccess,
  onBack,
  onUpload,
  onDeleted,
}: PreviewPanelProps) {
  const [width, setWidth] = useState(308);
  if (wide && !preview) return null;
  const open = opened.state === "open" ? opened.item : undefined;
  return (
    <>
      {wide ? (
        <div
          role="separator"
          aria-label="Preview width"
          aria-orientation="vertical"
          aria-valuenow={width}
          aria-valuemin={240}
          aria-valuemax={560}
          tabIndex={0}
          className="w-1.5 shrink-0 cursor-col-resize touch-none border-r border-line hover:bg-well focus:bg-well"
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              setWidth(Math.min(560, Math.max(240, width + (e.key === "ArrowLeft" ? 20 : -20))));
            }
          }}
          onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
              setWidth(
                Math.min(
                  560,
                  Math.max(
                    240,
                    Math.round(
                      (e.currentTarget.parentElement?.getBoundingClientRect().right ?? 0) -
                        e.clientX,
                    ),
                  ),
                ),
              );
          }}
        />
      ) : null}
      <section
        aria-label="File preview"
        style={wide ? { width, maxWidth: "44%" } : undefined}
        className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-none"
      >
        {open ? (
          <FileView
            key={open.id}
            item={open}
            guildId={guildId}
            onOpenStep={onOpenStep}
            onAccess={() => onAccess(open)}
            onBack={wide ? undefined : onBack}
            onDeleted={onDeleted}
          />
        ) : !loaded ? null : (
          <div className="grid flex-1 place-items-center p-6">
            <NoOpenFile
              opened={opened}
              listed={listed}
              onUpload={onUpload}
              onShowList={wide ? undefined : onBack}
            />
          </div>
        )}
      </section>
    </>
  );
}

type NoOpenFileProps = {
  /** What the page opens, which is no file. */
  opened: OpenItem<FileItem>;
  /** Whether the page lists any file, every one of them greyed when none is open. */
  listed: boolean;
  onUpload: () => void;
  /** Shows the list again, on a screen where it and the file pane take turns. */
  onShowList: (() => void) | undefined;
};

/**
 * The file pane with no file open: the chosen path is not listed on the page, no file is listed
 * yet, or every listed file is greyed.
 */
function NoOpenFile({ opened, listed, onUpload, onShowList }: NoOpenFileProps) {
  if (opened.state === "unlisted") {
    return <UnlistedItem kind="file" path={opened.path} icon={Paperclip} onShowList={onShowList} />;
  }
  return (
    <EmptyState
      icon={Paperclip}
      title={listed ? "No file reached" : "No files yet"}
      description={
        listed
          ? "No row reaches the listed files for this page. Open a greyed file to change its access."
          : "Agents share files with their file tools."
      }
      action={
        <Button size="sm" onClick={onUpload}>
          Upload a file
        </Button>
      }
    />
  );
}

type FileSelectionBarProps = {
  /** The files of the selection the page shows, in its order. */
  selection: readonly FileItem[];
  onClear: () => void;
  /** Runs once a confirmed delete has sent every request, with what each one did. */
  onDeletionSettled: (outcome: FileDeletionOutcome) => void;
};

/**
 * How many files are selected, and the actions on them: clearing the selection, and deleting the
 * files once the operator confirms. The delete acts on the files the confirmation named, one request
 * at a time, and a second confirm while it runs sends nothing more.
 */
function FileSelectionBar({ selection, onClear, onDeletionSettled }: FileSelectionBarProps) {
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: (files: readonly FileItem[]) => deleteFilesInTurn(files, deleteFile),
    onSettled: () => client.invalidateQueries({ queryKey: fileKeys.fileLists }),
  });
  const [confirming, setConfirming] = useState<readonly FileItem[] | null>(null);
  const [saving, setSaving] = useState(false);
  const running = useRef<Promise<void> | null>(null);

  const deleteConfirmed = (files: readonly FileItem[]) => {
    running.current ??= remove.mutateAsync(files).then((outcome) => {
      running.current = null;
      onDeletionSettled(outcome);
      const deleted = outcome.deleted.length;
      if (deleted > 0)
        toast({ kind: "success", title: `${deleted} ${deleted === 1 ? "file" : "files"} deleted` });
      if (outcome.failed.length > 0) toast(fileDeletionFailureToast(outcome.failed));
    });
    return running.current;
  };

  return (
    <>
      {selection.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto text-sm">{selection.length} selected</span>
          <Button variant="ghost" size="xs" onClick={onClear}>
            Clear selection
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={saving}
            onClick={() => {
              setSaving(true);
              void downloadSelection(selection)
                .catch((error: Error) =>
                  toast({
                    kind: "error",
                    title: "Couldn't download files",
                    description: error.message,
                  }),
                )
                .finally(() => setSaving(false));
            }}
          >
            <Icon icon={Download} size={14} />
            {saving ? "Downloading…" : selection.length > 1 ? "Download ZIP" : "Download selected"}
          </Button>
          <Button variant="outline" size="xs" onClick={() => setConfirming(selection)}>
            <Icon icon={Trash2} size={14} />
            Delete selected
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        kind="destructive"
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={`Delete ${confirming?.length ?? 0} ${confirming?.length === 1 ? "file" : "files"}?`}
        description={
          <>
            {confirming?.map((item) => (
              <span key={item.id} className="block font-mono text-sm break-all">
                {item.name}
              </span>
            ))}
            <span className="mt-2 block">
              Each file and its bytes are removed, for every guild and agent it is shared with.
              Agents that fetched one keep their copies.
            </span>
          </>
        }
        confirmLabel="Delete files"
        onConfirm={() => (confirming ? deleteConfirmed(confirming) : undefined)}
      />
    </>
  );
}

type FileViewProps = {
  item: FileItem;
  guildId: string;
  onOpenStep?: OpenChangeStep | undefined;
  /** Opens the file's access list. */
  onAccess: () => void;
  onBack?: (() => void) | undefined;
  onDeleted: () => void;
};

/** One file: its path and provenance, what it is, and the actions on it. */
function FileView({ item, guildId, onOpenStep, onAccess, onBack, onDeleted }: FileViewProps) {
  const remove = useDeleteFile();
  const [deleting, setDeleting] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const download = async () => {
    setDownloading(true);
    const outcome = await attemptFileDownload(item.id, item.name);
    setDownloading(false);
    if (outcome.kind === "failed") {
      toast({ kind: "error", title: "Couldn't download the file", description: outcome.reason });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2">
        {onBack ? (
          <IconButton
            icon={ArrowLeft}
            label="Back to files"
            variant="ghost"
            size={28}
            onClick={onBack}
          />
        ) : null}

        <Button variant="outline" size="xs" onClick={onAccess}>
          <Icon icon={ShieldCheck} size={14} />
          Access
        </Button>
        <Button variant="outline" size="xs" disabled={downloading} onClick={() => void download()}>
          <Icon icon={Download} size={14} />
          {downloading ? "Downloading…" : "Download"}
        </Button>
        <IconButton
          icon={Trash2}
          label={`Delete ${item.name}`}
          variant="ghost"
          size={28}
          onClick={() => setDeleting(true)}
        />
      </div>
      <h3 className="font-mono text-sm">{item.name}</h3>
      <FilePreview key={item.version} item={item} />
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <ModeTag mode={item.viewer_mode} />
        {item.author} · {relativeTime(item.updated_at)}
      </div>
      <LatestChange
        displayPath={item.display_path}
        guildId={guildId}
        {...(onOpenStep ? { onOpenStep } : {})}
      />

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted">Description</dt>
        <dd className="min-w-0 break-words">{item.description}</dd>
        <dt className="text-muted">Type</dt>
        <dd className="font-mono">{item.mime}</dd>
        <dt className="text-muted">Size</dt>
        <dd>{formatSize(item.bytes)}</dd>
        <dt className="text-muted">Version</dt>
        <dd>{item.version}</dd>
        <dt className="text-muted">Display path</dt>
        <dd className="min-w-0 font-mono text-xs">{item.display_path}</dd>
      </dl>
      <p className="text-sm text-muted">
        Agents fetch this file into their home with <code>file_fetch</code> and replace it with{" "}
        <code>file_put</code>. Its bytes never reach a model.
      </p>

      <ConfirmDialog
        kind="destructive"
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${item.name}?`}
        description="The file and its bytes are removed. Agents that fetched it keep their copies."
        confirmLabel="Delete file"
        onConfirm={() =>
          remove.mutateAsync(item.id).then(
            () => {
              onDeleted();
              toast({ kind: "success", title: `${item.name} deleted` });
            },
            (error: Error) => {
              toast({
                kind: "error",
                title: "Couldn't delete the file",
                description: error.message,
              });
              throw error;
            },
          )
        }
      />
    </div>
  );
}

type UploadDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The page the file is uploaded on: its first row names the page's guild or agent. */
  page: ReachSubject;
  /** The guild the file is homed in. */
  guildId: string;
  /** The files the page lists, in both sections: one of the same name is the file the upload replaces. */
  listed: readonly FileItem[];
  onUploaded: (file: StoredFile) => void;
};

/**
 * Picks a file, says what it is, and names who reaches it first: the page's guild or agent at
 * write unless the operator picks another. A new file is homed in the page's guild. A file of the
 * same name in the page's list is replaced over the version the list loaded and keeps its home;
 * any other upload only creates.
 */
function UploadDialog({
  open,
  onOpenChange,
  page,
  guildId,
  listed,
  onUploaded,
}: UploadDialogProps) {
  const upload = useUploadFile();
  const { org } = useIdentity();
  const pageAccess: AccessRow = { ...page, mode: "write" };
  const [file, setFile] = useState<File | null>(null);
  const [description, setDescription] = useState("");
  const [access, setAccess] = useState<AccessRow>(pageAccess);
  const [touched, setTouched] = useState(false);
  const problem = uploadProblem(file, description, org.max_file_mib * 1024 * 1024);
  const expectedVersion = file ? uploadExpectedVersion(file.name, listed) : 0;
  const replacing = file !== null && expectedVersion > 0;

  const close = () => {
    setFile(null);
    setDescription("");
    setAccess(pageAccess);
    setTouched(false);
    upload.reset();
    onOpenChange(false);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (problem || !file) return;
    upload.mutate(
      {
        file,
        description,
        access,
        homeGuildId: guildId,
        expectedVersion,
      },
      {
        onSuccess: (item) => {
          onUploaded(item);
          toast({ kind: "success", title: `${item.name} uploaded` });
          close();
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent size="sm">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader
            title="Upload a file"
            description="A file of the same name in this list is replaced and keeps its access list and home; a name another file of the organisation holds is refused."
          />
          <DialogBody>
            <div className="flex flex-col gap-3">
              <label className="flex flex-col gap-1 text-sm">
                <span className="text-muted">File</span>
                <input
                  type="file"
                  className="text-sm"
                  disabled={upload.isPending}
                  onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)}
                />
              </label>
              <TextField
                tone="surface"
                label="Description"
                placeholder="What the file is, in a sentence"
                value={description}
                maxLength={400}
                disabled={upload.isPending}
                onChange={(event) => setDescription(event.currentTarget.value)}
                {...(touched && problem ? { error: problem } : {})}
              />
              {replacing ? (
                <Banner tone="info" title={`Replaces ${file.name}`}>
                  The listed file of this name is replaced, and keeps its home and access list.
                </Banner>
              ) : (
                <>
                  <HomeGuildField guildId={guildId} />
                  <StartingAccessField
                    value={access}
                    onChange={setAccess}
                    disabled={upload.isPending}
                  />
                </>
              )}
              {upload.isError ? (
                <Banner tone="error" title="Couldn't upload the file">
                  {uploadFailure(upload.error, upload.variables?.expectedVersion)}
                </Banner>
              ) : null}
            </div>
          </DialogBody>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={upload.isPending}>
              {upload.isPending ? "Uploading…" : "Upload"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
