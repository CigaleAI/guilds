import { ArrowUp, Paperclip, X } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type ComponentProps,
  type KeyboardEvent,
  type DragEvent,
  type ReactNode,
} from "react";
import { cn } from "../../cn";
import type { IdentityTone } from "../../identity";
import { Icon } from "../../primitives/Icon";
import { Kbd } from "../../primitives/Kbd";
import { Button } from "../actions/Button";
import { IconButton } from "../actions/IconButton";
import { Avatar } from "../identity/Avatar";
import { Tooltip } from "../overlays/Tooltip";
import {
  FileChips,
  FileOptions,
  expandFiles,
  fileDraft,
  type ComposerFile,
  type FilePicker,
} from "./ComposerFiles";
import {
  completionQueryAt,
  matchingFiles,
  matchesReference,
  type CompletionQuery,
} from "./composerQueries";

/** Someone the message can tag with `@name`: an agent, a person, or `user` for every operator. */
export type MentionCandidate = {
  name: string;
  /** Shown as the candidate's avatar; people without one show initials on dusk. */
  tone?: IdentityTone;
  src?: string;
  /** What the name reaches, such as "every operator". */
  hint?: string;
};

/** Something the message can refer to with `#label`, such as an objective. */
export type ReferenceCandidate = {
  id: string;
  label: string;
  /** What stands beside the label, such as the state of an objective. */
  hint?: string;
};

/** How a sent message ended: the app took it, or refused it and the operator still has it. */
export type SendOutcome = "delivered" | "failed";

export type ComposerProps = Omit<ComponentProps<"form">, "onSubmit" | "children"> & {
  /** Accessible name of the message box, such as "Message managooor". */
  label: string;
  placeholder: string;
  /**
   * Called with the trimmed message, and any attached image files, on Enter or Send. The box
   * empties at once; a `failed` outcome puts the message and its files back if the operator has
   * not typed in the box since, so they can send it again.
   */
  onSend?: (message: string, files?: File[]) => Promise<SendOutcome>;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** A run is generating: Send waits for it, and Cancel stops it when `onCancel` is given. */
  generating?: boolean;
  onCancel?: () => void;
  disabled?: boolean;
  /** `card`: message box over a hint row with Cancel and Send. `inline`: one row with a round send. */
  variant?: "card" | "inline" | "field";
  /** A field inside a larger form leaves submitting the draft and its images to that form. */
  onFilesChange?: (files: File[]) => void;
  filePicker?: FilePicker;
  /** Where uploaded images will be shared. */
  attachmentHint?: string;
  inputId?: string;
  tone?: "paper" | "surface";
  /** Replaces the keyboard hint in a card, such as a note on where the message is sent. */
  footnote?: ReactNode;
  autoFocus?: boolean;
  name?: string;
  /** Typing `@` offers these names; arrows move, Enter or Tab picks, Escape dismisses. */
  mentions?: readonly MentionCandidate[];
  /**
   * Typing `#` offers these by label, with the same keys; picking one writes `#label` and calls
   * `onReference` with it.
   */
  references?: readonly ReferenceCandidate[];
  onReference?: (reference: ReferenceCandidate) => void;
  /** Names the list of references, such as "Objective". */
  referencesLabel?: string;
  /**
   * Drop, paste or pick JPEG, PNG, GIF, or WebP files (at most 4, 10 MiB
   * each). Send may be an empty caption with images.
   */
  acceptAttachments?: boolean;
  /**
   * Why the paperclip is off. Direct chat always passes this when the model
   * refuses images, so the control stays visible and the tooltip explains.
   */
  attachmentsUnavailable?: string;
};

const tones = { paper: "bg-paper", surface: "bg-surface" } as const;

const ATTACHMENT_ACCEPT = "image/jpeg,image/png,image/gif,image/webp";
const ATTACHMENT_KINDS = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
const MAX_COMPOSER_ATTACHMENTS = 4;
const MAX_COMPOSER_ATTACHMENT_BYTES = 10 * 1024 * 1024;

type PendingFile = { key: string; file: File };

function isAttachableImage(file: File): boolean {
  if (file.size <= 0 || file.size > MAX_COMPOSER_ATTACHMENT_BYTES) return false;
  if (!file.type || file.type === "application/octet-stream")
    return /\.(jpe?g|gif|webp|png)$/i.test(file.name);
  return ATTACHMENT_KINDS.has(file.type);
}

/**
 * Where an operator writes to an agent, the guild or the coach. Enter sends, Shift+Enter breaks
 * the line, and the box grows with its text. Typing `@` completes a tag and `#` a reference, when
 * the composer is given either.
 */
export function Composer({
  label,
  placeholder,
  onSend,
  filePicker,
  attachmentHint,
  onFilesChange,
  inputId,
  value,
  defaultValue = "",
  onValueChange,
  generating = false,
  onCancel,
  disabled = false,
  variant = "card",
  tone = "surface",
  footnote,
  autoFocus,
  name,
  mentions,
  references,
  onReference,
  referencesLabel = "Reference",
  acceptAttachments = false,
  attachmentsUnavailable,
  className,
  ...props
}: ComposerProps) {
  const [inner, setInner] = useState(defaultValue);
  const message = value ?? inner;
  const { draft: text, paths } = filePicker
    ? fileDraft(message)
    : { draft: message, paths: new Map<string, string>() };
  const [scroll, setScroll] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [fileError, setFileError] = useState("");
  // What the box holds after the last edit, read once a send's outcome arrives.
  const held = useRef(text);
  const box = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const pendingRef = useRef(pending);
  const canSend = !disabled && !generating && (text.trim().length > 0 || pending.length > 0);

  useEffect(() => {
    pendingRef.current = pending;
    onFilesChange?.(pending.map((item) => item.file));
  }, [pending, onFilesChange]);
  useEffect(() => {
    return () => {
      for (const item of pendingRef.current) URL.revokeObjectURL(item.key);
    };
  }, []);
  const listId = useId();
  const [query, setQuery] = useState<CompletionQuery | null>(null);
  const [active, setActive] = useState(0);
  const completions = {
    mentions: Boolean(mentions?.length),
    references: Boolean(references?.length),
    files: Boolean(filePicker),
  };
  const completes = completions.mentions || completions.references || completions.files;
  const searching = query?.kind === "file" && filePicker;
  const fileHits = searching && query ? matchingFiles(searching.items, query.text) : [];
  const mentionHits =
    query?.kind === "mention" && mentions
      ? mentions.filter((candidate) => candidate.name.startsWith(query.text)).slice(0, 6)
      : [];
  const referenceHits =
    query?.kind === "reference" && references
      ? references.filter((candidate) => matchesReference(candidate.label, query.text)).slice(0, 6)
      : [];
  const hitCount = mentionHits.length + referenceHits.length + fileHits.length;
  const suggesting = hitCount > 0;

  function trackCaret() {
    const el = box.current;
    if (!el || !completes) return;
    const next = completionQueryAt(el.value, el.selectionStart ?? 0, completions);
    if (next?.kind === "file") filePicker?.onSearch();
    setQuery((current) =>
      current?.kind === next?.kind && current?.start === next?.start && current?.text === next?.text
        ? current
        : next,
    );
    if (next?.kind !== query?.kind || next?.text !== query?.text) setActive(0);
  }

  /** Writes `inserted` over what the caret was completing and puts the caret after it. */
  function complete(inserted: string) {
    if (!query) return;
    const next = text.slice(0, query.start) + inserted + text.slice(query.end);
    const caret = query.start + inserted.length;
    change(next);
    setQuery(null);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(caret, caret);
    });
  }

  function pick(candidate: MentionCandidate) {
    complete(`@${candidate.name} `);
  }

  function pickReference(candidate: ReferenceCandidate) {
    complete(`#${candidate.label} `);
    onReference?.(candidate);
  }

  function pickFile(file: ComposerFile) {
    // A closing bracket ends a reference. Use the other shared-file syntax for those names.
    if (file.name.includes("]")) {
      const prefix = file.path.slice(0, -file.name.length);
      const encoded = encodeURIComponent(file.name).replaceAll("(", "%28").replaceAll(")", "%29");
      complete("[File](" + prefix + encoded + ") ");
      filePicker?.onPick(file);
      return;
    }
    const token = "[[" + file.name + "]]";
    paths.set(token, file.path);
    complete(token + " ");
    filePicker?.onPick(file);
  }

  /** Picks the suggestion at `index`; false when there is none. */
  function pickAt(index: number): boolean {
    const mention = mentionHits[index];
    const reference = referenceHits[index];
    const file = fileHits[index];
    if (mention) pick(mention);
    else if (reference) pickReference(reference);
    else if (file) pickFile(file);
    return Boolean(mention ?? reference ?? file);
  }

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  function change(next: string) {
    held.current = next;
    const expanded = paths.size ? expandFiles(next, paths) : next;
    if (value === undefined) setInner(expanded);
    onValueChange?.(expanded);
  }

  function addFiles(files: File[]) {
    if (!acceptAttachments || disabled || generating) return;
    const room = MAX_COMPOSER_ATTACHMENTS - pending.length;
    if (files.some((file) => !isAttachableImage(file))) {
      setFileError("Choose JPEG, PNG, GIF or WebP images up to 10 MiB each.");
    } else {
      setFileError(files.length > room ? "You can attach up to four images." : "");
    }
    const extras: PendingFile[] = [];
    for (const file of files) {
      if (!isAttachableImage(file) || extras.length >= room) continue;
      extras.push({ key: URL.createObjectURL(file), file });
    }
    if (extras.length) setPending((current) => [...current, ...extras]);
  }

  function removeFile(key: string) {
    setFileError("");
    setPending((current) => {
      const next = current.filter((item) => item.key !== key);
      for (const item of current) {
        if (item.key === key) URL.revokeObjectURL(item.key);
      }
      return next;
    });
  }

  async function send() {
    if (!canSend || !onSend) return;
    setQuery(null);
    setFileError("");
    const files = pending.map((item) => item.file);
    change("");
    setPending((current) => {
      for (const item of current) URL.revokeObjectURL(item.key);
      return [];
    });
    const outcome = await onSend(message.trim(), files.length ? files : undefined);
    if (outcome === "delivered" || held.current !== "") return;
    change(message);
    if (files.length) addFiles(files);
  }

  function onPick(event: ChangeEvent<HTMLInputElement>) {
    addFiles(Array.from(event.currentTarget.files ?? []));
    event.currentTarget.value = "";
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!acceptAttachments) return;
    const images = Array.from(event.clipboardData.files);
    if (!images.length) return;
    event.preventDefault();
    addFiles(images);
  }

  const drop = {
    onDragOver(event: DragEvent) {
      if (!showAttach || !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect =
        acceptAttachments && !disabled && !generating ? "copy" : "none";
      setDragging(event.dataTransfer.dropEffect === "copy");
    },
    onDragLeave(event: DragEvent) {
      if (!(
        event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)
      ))
        setDragging(false);
    },
    onDrop(event: DragEvent) {
      setDragging(false);
      if (!showAttach || !event.dataTransfer.files.length) return;
      event.preventDefault();
      addFiles(Array.from(event.dataTransfer.files));
    },
  };

  const showAttach = acceptAttachments || Boolean(attachmentsUnavailable);
  const attachHint = !acceptAttachments
    ? (attachmentsUnavailable ?? "This model does not accept images")
    : pending.length >= MAX_COMPOSER_ATTACHMENTS
      ? "At most four images per message"
      : "Attach a JPEG, PNG, GIF, or WebP image";
  const attachDisabled =
    !acceptAttachments || disabled || generating || pending.length >= MAX_COMPOSER_ATTACHMENTS;

  const fileField = acceptAttachments ? (
    <input
      ref={fileInput}
      type="file"
      accept={ATTACHMENT_ACCEPT}
      multiple
      className="hidden"
      onChange={onPick}
    />
  ) : null;

  const previews =
    fileError || pending.length ? (
      <>
        {fileError ? (
          <span role="alert" className="text-xs text-plum-t">
            {fileError}
          </span>
        ) : null}
        {pending.length && attachmentHint ? (
          <span className="text-xs text-muted">{attachmentHint}</span>
        ) : null}
        {pending.length ? (
          <ul className="flex flex-wrap gap-2">
            {pending.map((item) => (
              <li key={item.key} className="relative">
                <img
                  src={item.key}
                  alt={item.file.name}
                  className="size-14 rounded-md object-cover"
                />
                <IconButton
                  type="button"
                  icon={X}
                  label={`Remove ${item.file.name}`}
                  variant="ink"
                  size={24}
                  className="absolute -top-1.5 -right-1.5"
                  onClick={() => removeFile(item.key)}
                />
              </li>
            ))}
          </ul>
        ) : null}
      </>
    ) : null;

  const attachControl = (
    <IconButton
      type="button"
      icon={Paperclip}
      label={attachHint}
      variant="ghost"
      size={36}
      disabled={attachDisabled}
      onClick={() => fileInput.current?.click()}
    />
  );
  const attachButton = showAttach ? (
    <Tooltip label={attachHint}>
      {attachDisabled ? (
        <span className="inline-flex" tabIndex={0}>
          {attachControl}
        </span>
      ) : (
        attachControl
      )}
    </Tooltip>
  ) : null;

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((suggesting || searching) && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setQuery(null);
      return;
    }
    if (suggesting) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((index) => (index + step + hitCount) % hitCount);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        if (pickAt(active)) {
          event.preventDefault();
          return;
        }
      }
    }
    if (searching && !suggesting && searching.status && event.key === "Enter") {
      event.preventDefault();
      return;
    }
    if (variant !== "field" && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  }

  const textarea = (
    <div className={cn("relative flex min-w-0 flex-col", variant === "inline" && "my-2.5")}>
      <textarea
        id={inputId}
        onScroll={(event) => setScroll(event.currentTarget.scrollTop)}
        ref={box}
        rows={variant === "field" ? 3 : 1}
        name={name}
        aria-label={label}
        placeholder={placeholder}
        value={text}
        disabled={disabled}
        autoFocus={autoFocus}
        onChange={(event) => {
          change(event.currentTarget.value);
          trackCaret();
        }}
        onSelect={trackCaret}
        onPaste={onPaste}
        onBlur={() => setQuery(null)}
        onKeyDown={onKeyDown}
        {...(completes
          ? {
              role: "combobox",
              "aria-autocomplete": "list" as const,
              "aria-expanded": suggesting || Boolean(searching),
              "aria-controls": listId,
              ...(suggesting ? { "aria-activedescendant": `${listId}-${active}` } : {}),
            }
          : {})}
        className={cn(
          "max-h-60 w-full min-w-0 resize-none overflow-y-auto bg-transparent text-md text-fg outline-none",
          "placeholder:text-muted focus-visible:outline-none disabled:cursor-not-allowed",
          variant === "card" && "min-h-10",
          variant === "field" && "min-h-18",
        )}
      />
      {filePicker && paths.size ? (
        <FileChips draft={text} paths={paths} scroll={scroll} onOpen={filePicker.onOpen} />
      ) : null}
    </div>
  );

  const optionClass =
    "flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1.5 selected:bg-well";
  const suggestionList = searching ? (
    <FileOptions
      field={variant === "field"}
      picker={searching}
      hits={fileHits}
      listId={listId}
      active={active}
      onActive={setActive}
      onPick={pickFile}
    />
  ) : suggesting ? (
    <ul
      id={listId}
      role="listbox"
      aria-label={query?.kind === "reference" ? referencesLabel : "Mention"}
      className="absolute bottom-full left-0 z-10 mb-2 flex w-72 max-w-full flex-col gap-0.5 rounded-lg bg-paper p-1.5 text-fg shadow-pop"
    >
      {mentionHits.map((candidate, index) => (
        <li
          key={candidate.name}
          id={`${listId}-${index}`}
          role="option"
          aria-selected={index === active}
          onMouseDown={(event) => {
            event.preventDefault();
            pick(candidate);
          }}
          onMouseEnter={() => setActive(index)}
          className={optionClass}
        >
          <Avatar
            name={candidate.name}
            tone={candidate.tone ?? "dusk"}
            size={24}
            {...(candidate.src ? { src: candidate.src } : {})}
            round={!candidate.tone}
          />
          <span className="truncate font-mono text-sm font-medium">{candidate.name}</span>
          {candidate.hint ? (
            <span className="ml-auto truncate text-xs text-muted">{candidate.hint}</span>
          ) : null}
        </li>
      ))}
      {referenceHits.map((candidate, index) => (
        <li
          key={candidate.id}
          id={`${listId}-${index}`}
          role="option"
          aria-selected={index === active}
          onMouseDown={(event) => {
            event.preventDefault();
            pickReference(candidate);
          }}
          onMouseEnter={() => setActive(index)}
          className={optionClass}
        >
          <span className="truncate text-sm font-medium">{candidate.label}</span>
          {candidate.hint ? (
            <span className="ml-auto shrink-0 text-xs text-muted">{candidate.hint}</span>
          ) : null}
        </li>
      ))}
    </ul>
  ) : null;

  const frame = cn(
    "text-fg transition-shadow focus-within:ring-2 focus-within:ring-focus",
    tones[tone],
    dragging && "ring-2 ring-focus",
  );

  if (variant === "field") {
    return (
      <div
        {...drop}
        className={cn(frame, "relative flex flex-col gap-2 rounded-xl px-3.5 py-3", className)}
      >
        {fileField}
        {previews}
        {textarea}
        {suggestionList}
        <div className="flex items-center justify-between gap-2 text-xs text-muted">
          <span>Type + for files or drop an image to share with the guild</span>
          {attachButton}
        </div>
      </div>
    );
  }

  if (variant === "inline") {
    return (
      <form
        {...drop}
        className={cn(
          frame,
          "relative flex items-end gap-2.5 rounded-xl py-2 pr-2 pl-5",
          className,
        )}
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
        {...props}
      >
        {fileField}
        {suggestionList}
        <div className="flex min-h-11 min-w-0 flex-1 flex-col justify-center gap-2">
          {previews}
          {textarea}
        </div>
        {attachButton}
        <IconButton
          type="submit"
          icon={ArrowUp}
          label="Send"
          variant="ink"
          size={44}
          disabled={!canSend}
        />
      </form>
    );
  }

  return (
    <form
      {...drop}
      className={cn(
        frame,
        "@container relative flex flex-col gap-3 rounded-xl pt-3.5 pr-3.5 pb-2.5 pl-5",
        className,
      )}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      {...props}
    >
      {fileField}
      {suggestionList}
      {previews}
      {textarea}
      <div className="flex flex-wrap items-center gap-2">
        {footnote ? (
          <span className="min-w-0 flex-1 text-xs text-pretty text-muted">{footnote}</span>
        ) : (
          <span className="flex items-center gap-2 text-xs whitespace-nowrap text-muted">
            <Kbd className={cn(tone === "paper" && "bg-surface")}>↵ Enter</Kbd>
            <span>
              to send
              <span className="hidden @md:inline">
                {" "}
                · Shift+Enter for newline{filePicker ? " · + for files" : null}
              </span>
            </span>
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {attachButton}
          {generating && onCancel ? (
            <Button variant="outline" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          <Button type="submit" variant="accent" disabled={!canSend}>
            Send
            <Icon icon={ArrowUp} size={14} />
          </Button>
        </div>
      </div>
    </form>
  );
}
