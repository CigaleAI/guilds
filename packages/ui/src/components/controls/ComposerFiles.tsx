import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "../../cn";

export type ComposerFile = {
  name: string;
  description: string;
  path: string;
  thumbnail: ReactNode;
};

export type FilePicker = {
  items: readonly ComposerFile[];
  status?: string;
  onSearch: () => void;
  onPick: (file: ComposerFile) => void;
  onOpen: (path: string) => void;
};

/** Keep the file name compact while editing and send its full display path. */
export function fileDraft(text: string) {
  const paths = new Map<string, string>();
  const draft = text.replace(
    /\[\[(org\/[^/\]\n]+\/files\/([^/\]\n]+))\]\]/g,
    (_, path: string, name: string) => {
      const token = "[[" + name + "]]";
      paths.set(token, path);
      return token;
    },
  );
  return { draft, paths };
}

export function expandFiles(text: string, paths: ReadonlyMap<string, string>): string {
  return text.replace(/\[\[[^/\]\n]+\]\]/g, (token) => {
    const path = paths.get(token);
    return path ? "[[" + path + "]]" : token;
  });
}

/** Inline file buttons over the matching spans of the textarea. The rest passes clicks through. */
type FileChipsProps = {
  draft: string;
  paths: ReadonlyMap<string, string>;
  onOpen: FilePicker["onOpen"];
  scroll: number;
};

export function FileChips({ draft, paths, onOpen, scroll }: FileChipsProps) {
  const mirror = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (mirror.current) mirror.current.scrollTop = scroll;
  }, [scroll]);
  return (
    <div
      ref={mirror}
      className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap text-md text-transparent [overflow-wrap:break-word]"
    >
      {draft.split(/(\[\[[^/\]\n]+\]\])/g).map((part, index) => {
        const path = paths.get(part);
        return path ? (
          <span
            key={index}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpen(path);
              }
            }}
            title={"Download " + part.slice(2, -2)}
            onClick={() => onOpen(path)}
            className="pointer-events-auto inline cursor-pointer rounded-xs bg-well text-signal-t ring-1 ring-well hover:underline [font:inherit]"
          >
            <span className="relative text-transparent" aria-hidden="true">
              {"[["}
              <span className="absolute inset-0 text-signal-t">+</span>
            </span>
            {part.slice(2, -2)}
            <span className="text-transparent" aria-hidden="true">
              {"]]"}
            </span>
          </span>
        ) : (
          part
        );
      })}
    </div>
  );
}

type FileOptionsProps = {
  field: boolean;
  hits: ComposerFile[];
  picker: FilePicker;
  listId: string;
  active: number;
  onActive: (index: number) => void;
  onPick: (file: ComposerFile) => void;
};

export function FileOptions({
  field,
  hits,
  picker,
  listId,
  active,
  onActive,
  onPick,
}: FileOptionsProps) {
  const selected = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const option = selected.current;
    const list = option?.parentElement;
    if (!list || !option) return;
    const top = option.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const bottom = top + option.offsetHeight - list.clientHeight;
    if (top < 0) list.scrollTop += top;
    else if (bottom > 0) list.scrollTop += bottom;
  }, [active]);
  return (
    <ul
      id={listId}
      role="listbox"
      aria-label="Files"
      className={cn(
        "z-10 max-w-full overflow-y-auto rounded-lg bg-paper p-1.5 text-fg shadow-pop",
        field ? "max-h-40 w-full" : "absolute bottom-full left-0 mb-2 max-h-60 w-88",
      )}
    >
      {!hits.length ? (
        <li className="p-2 text-sm text-muted">{picker.status ?? "No matching files"}</li>
      ) : null}
      {hits.map((file, index) => (
        <li
          ref={index === active ? selected : null}
          key={file.path}
          id={listId + "-" + index}
          role="option"
          aria-selected={index === active}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={() => onActive(index)}
          onClick={() => onPick(file)}
          className={cn(
            "flex cursor-pointer items-center gap-2.5 rounded-sm px-2 py-1.5",
            index === active && "bg-well",
          )}
        >
          {file.thumbnail}
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium">{file.name}</span>
            <span className="block truncate text-xs text-muted">{file.description}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
