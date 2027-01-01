import { cva } from "class-variance-authority";
import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ComponentProps,
  type JSX,
  type ReactElement,
} from "react";
import type { Element, ElementContent } from "hast";
import renderMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { cn } from "../../cn";
import { CopyButton } from "../actions/CopyButton";
import { EmbedChip } from "./EmbedChip";
import { Mention } from "../identity/Mention";
import { embedKind, linkOpens, linkedFilePath, remarkEmbeds, type EmbedMode } from "./embeds";
import { remarkMentions } from "./mentions";

export type MarkdownDensity = "document" | "compact";
/** `tinted` reads on a soft coloured ground, such as a person's message bubble. */
export type MarkdownTone = "default" | "tinted";

/** The tone Markdown takes when none is passed; a bubble sets it for what it holds. */
export const MarkdownToneContext = createContext<MarkdownTone>("default");

type MarkdownSettings = {
  density: MarkdownDensity;
  tone: MarkdownTone;
  onOpenEmbed: ((path: string) => void) | undefined;
  onOpenFile: ((path: string) => void) | undefined;
  isBrokenEmbed: ((path: string) => boolean) | undefined;
};

const Settings = createContext<MarkdownSettings>({
  density: "document",
  tone: "default",
  onOpenEmbed: undefined,
  onOpenFile: undefined,
  isBrokenEmbed: undefined,
});
const ListKind = createContext<{ ordered: boolean; depth: number } | null>(null);
const InsidePre = createContext(false);

const root = cva("flex min-w-0 flex-col wrap-break-word", {
  variants: {
    density: {
      document: "gap-3 text-md leading-relaxed",
      compact: "gap-2 text-sm leading-normal",
    },
    tone: {
      default: "text-fg-2",
      tinted: "text-fg",
    },
  },
});

/** Headings and bold text step up from body grey to full ink. */
const strongTone = { default: "text-fg", tinted: "text-fg" };

const heading = cva("font-semibold", {
  variants: {
    level: { 1: "", 2: "", 3: "", 4: "" },
    density: { document: "not-first:pt-2", compact: "not-first:pt-1" },
    tone: strongTone,
  },
  compoundVariants: [
    { density: "document", level: 1, className: "type-h2" },
    { density: "document", level: 2, className: "text-xl" },
    { density: "document", level: 3, className: "text-lg" },
    { density: "document", level: 4, className: "text-md" },
    { density: "compact", level: 1, className: "text-lg" },
    { density: "compact", level: 2, className: "text-md" },
    { density: "compact", level: 3, className: "text-sm" },
    { density: "compact", level: 4, className: "text-sm" },
  ],
});

const measure = { document: "max-w-170", compact: "" };

const link = cva("underline underline-offset-2 hover:decoration-2", {
  variants: { tone: { default: "text-signal-t", tinted: "text-fg" } },
});

const list = cva("", {
  variants: {
    ordered: { true: "list-decimal pl-5", false: "" },
    density: { document: "space-y-1.5", compact: "space-y-1" },
    nested: { true: "pt-1.5", false: "" },
  },
});

const bullet = cva(
  "relative pl-4 before:absolute before:left-0.5 before:size-1.5 before:rounded-full",
  {
    variants: {
      density: { document: "before:top-2", compact: "before:top-1.5" },
      tone: { default: "before:bg-fg-2", tinted: "before:bg-fg-2" },
    },
  },
);

const numbered = cva("pl-1", {
  variants: { tone: { default: "marker:text-muted", tinted: "marker:text-fg-2" } },
});

const inlineCode = cva(
  "rounded-sm px-1.5 py-0.5 font-mono text-xs box-decoration-clone wrap-anywhere",
  {
    variants: {
      tone: { default: "bg-well text-fg", tinted: "bg-fg/10 text-fg" },
    },
  },
);

const codeBlock = cva("overflow-x-auto rounded-md bg-panel font-mono text-on-panel", {
  variants: {
    density: {
      document: "px-3.5 py-3 text-sm leading-relaxed",
      compact: "px-3 py-2.5 text-xs leading-normal",
    },
  },
});

const quote = cva("space-y-2 rounded-md italic", {
  variants: {
    density: { document: "px-3.5 py-3", compact: "px-3 py-2" },
    tone: { default: "bg-well text-fg-2", tinted: "bg-fg/5 text-fg-2" },
  },
});

const tableFrame = cva("max-w-full overflow-x-auto overscroll-contain rounded-md border", {
  variants: {
    tone: { default: "border-line-2", tinted: "border-fg/15" },
  },
});

const tableHead = { default: "bg-surface text-fg", tinted: "bg-fg/5 text-fg" };
const cellRule = { default: "border-line-2", tinted: "border-fg/15" };
const tableText = { document: "text-sm", compact: "text-xs" };
const ruleFill = { default: "bg-line-2", tinted: "bg-fg/15" };
type Props<K extends keyof JSX.IntrinsicElements> = ComponentProps<K> & ExtraProps;

function headingOf(level: 1 | 2 | 3 | 4, tagName: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
  return function MarkdownHeading({ node: _node, className, ...props }: Props<typeof tagName>) {
    const { density, tone } = useContext(Settings);
    return createElement(tagName, {
      ...props,
      className: cn(heading({ level, density, tone }), className),
    });
  };
}

function listOf(tag: "ul" | "ol") {
  const ordered = tag === "ol";
  return function MarkdownList({ node: _node, className, ...props }: Props<"ul" | "ol">) {
    const { density } = useContext(Settings);
    const parent = useContext(ListKind);
    const depth = parent ? parent.depth + 1 : 0;
    return (
      <ListKind.Provider value={{ ordered, depth }}>
        {createElement(tag, {
          ...props,
          className: cn(
            list({ ordered, density, nested: depth > 0 }),
            depth === 0 && measure[density],
            className,
          ),
        })}
      </ListKind.Provider>
    );
  };
}

function Paragraph({ node: _node, className, ...props }: Props<"p">) {
  const { density } = useContext(Settings);
  return <p className={cn(measure[density], className)} {...props} />;
}

/**
 * A link opens only where its destination is a place: a shared file's display path downloads the
 * file, and a web or mail address or a part of the same text is an anchor. Any other destination,
 * such as a path on an agent's machine, shows the link's text alone.
 */
function Link({ node: _node, className, href, children, ...props }: Props<"a">) {
  const { tone, onOpenFile } = useContext(Settings);
  const file = href ? linkedFilePath(href) : null;
  if (file !== null && onOpenFile) {
    return (
      <button
        type="button"
        title={`Download ${file}`}
        className={cn(link({ tone }), "cursor-pointer text-left", className)}
        onClick={() => onOpenFile(file)}
      >
        {children}
      </button>
    );
  }
  if (!href || !linkOpens(href)) {
    return (
      <span className={className} {...(href ? { title: href } : {})}>
        {children}
      </span>
    );
  }
  const external = /^https?:\/\//i.test(href);
  return (
    <a
      href={href}
      className={cn(link({ tone }), className)}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      {...props}
    >
      {children}
    </a>
  );
}

function ListItem({ node: _node, className, ...props }: Props<"li">) {
  const { density, tone } = useContext(Settings);
  const kind = useContext(ListKind);
  const isTask = className?.includes("task-list-item") ?? false;
  const style = isTask
    ? "list-none"
    : kind?.ordered
      ? numbered({ tone })
      : bullet({ density, tone });
  return <li className={cn(style, className)} {...props} />;
}

function Checkbox({ node: _node, className, ...props }: Props<"input">) {
  return (
    <input className={cn("mr-2 size-3.5 translate-y-0.5 accent-ink-fill", className)} {...props} />
  );
}

function Code({ node: _node, className, ...props }: Props<"code">) {
  const { tone } = useContext(Settings);
  const block = useContext(InsidePre);
  return <code className={cn(!block && inlineCode({ tone }), className)} {...props} />;
}

/** The language a fenced block names, from its code element's `language-*` class. */
function languageOf(node: Props<"pre">["node"]): string | null {
  const code = node?.children.find((child) => child.type === "element" && child.tagName === "code");
  const classes = code && code.type === "element" ? code.properties.className : undefined;
  const found = Array.isArray(classes)
    ? classes.map(String).find((name) => name.startsWith("language-"))
    : undefined;
  return found ? found.slice("language-".length) : null;
}

/** The text a node holds, as the DOM's `textContent` reads it. */
function textOf(node: Element | ElementContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "element") return node.children.map(textOf).join("");
  return "";
}

function CodeBlock({ node, className, ...props }: Props<"pre">) {
  const { density } = useContext(Settings);
  const language = languageOf(node);
  return (
    <InsidePre.Provider value={true}>
      <div className="relative">
        <pre className={cn(codeBlock({ density }), "pr-16", className)} {...props} />
        <div className="absolute top-1 right-1 flex items-center gap-1">
          {language ? <span className="font-mono text-2xs text-muted">{language}</span> : null}
          <CopyButton text={node ? textOf(node) : ""} what="code" size={24} />
        </div>
      </div>
    </InsidePre.Provider>
  );
}

function Quote({ node: _node, className, ...props }: Props<"blockquote">) {
  const { density, tone } = useContext(Settings);
  return <blockquote className={cn(quote({ density, tone }), className)} {...props} />;
}

function Table({ node: _node, className, ...props }: Props<"table">) {
  const { density, tone } = useContext(Settings);
  return (
    <div className={tableFrame({ tone })}>
      <table
        className={cn("w-max min-w-full border-collapse", tableText[density], className)}
        {...props}
      />
    </div>
  );
}

function TableHead({ node: _node, className, ...props }: Props<"thead">) {
  const { tone } = useContext(Settings);
  return <thead className={cn(tableHead[tone], className)} {...props} />;
}

function HeaderCell({ node: _node, className, ...props }: Props<"th">) {
  return (
    <th
      className={cn("px-3 py-2 text-left font-semibold whitespace-nowrap", className)}
      {...props}
    />
  );
}

function Cell({ node: _node, className, ...props }: Props<"td">) {
  const { tone } = useContext(Settings);
  return (
    <td
      className={cn("border-t px-3 py-2 align-top whitespace-nowrap", cellRule[tone], className)}
      {...props}
    />
  );
}

function Rule({ node: _node, className, ...props }: Props<"hr">) {
  const { tone } = useContext(Settings);
  return <hr className={cn("h-px border-0", ruleFill[tone], className)} {...props} />;
}

/** An image whose source is not a web address shows as its description, never as a broken picture. */
function Image({ node: _node, className, alt, src, ...props }: Props<"img">) {
  if (!src || !/^https?:\/\//i.test(src)) return <span className={className}>{alt}</span>;
  return <img src={src} alt={alt ?? ""} className={cn("max-w-full rounded-md", className)} {...props} />;
}

function Strong({ node: _node, className, ...props }: Props<"strong">) {
  const { tone } = useContext(Settings);
  return <strong className={cn("font-bold", strongTone[tone], className)} {...props} />;
}

/** The link a span carries: an `![[path]]` embed or a `[[path]]` reference. */
function spanLink(node: Props<"span">["node"]): { path: string; mode: EmbedMode } | null {
  const embed = node?.properties.dataEmbed;
  if (embed !== undefined) return { path: embed, mode: "embed" };
  const reference = node?.properties.dataReference;
  return reference !== undefined ? { path: reference, mode: "reference" } : null;
}

/** Spans only come from the embed and mention plugins; raw HTML never reaches the tree. */
function Span({ node, className, ...props }: Props<"span">) {
  const { tone, onOpenEmbed, onOpenFile, isBrokenEmbed } = useContext(Settings);
  const handle = node?.properties.dataMention;
  if (handle !== undefined) return <Mention handle={handle} tone={tone} />;
  const link = spanLink(node);
  if (link) {
    const onOpen = embedKind(link.path) === "file" ? onOpenFile : onOpenEmbed;
    return (
      <EmbedChip
        path={link.path}
        mode={link.mode}
        tone={tone}
        broken={isBrokenEmbed?.(link.path) ?? false}
        {...(onOpen ? { onOpen } : {})}
      />
    );
  }
  return <span className={className} {...props} />;
}

const components: Components = {
  h1: headingOf(1, "h1"),
  h2: headingOf(2, "h2"),
  h3: headingOf(3, "h3"),
  h4: headingOf(4, "h4"),
  h5: headingOf(4, "h5"),
  h6: headingOf(4, "h6"),
  p: Paragraph,
  a: Link,
  ul: listOf("ul"),
  ol: listOf("ol"),
  li: ListItem,
  input: Checkbox,
  code: Code,
  pre: CodeBlock,
  blockquote: Quote,
  table: Table,
  thead: TableHead,
  th: HeaderCell,
  td: Cell,
  hr: Rule,
  img: Image,
  strong: Strong,
  span: Span,
};

function parseMarkdownTree(source: string, mentionKey: string): ReactElement {
  return renderMarkdown({
    children: source,
    components,
    remarkPlugins: [
      remarkGfm,
      remarkBreaks,
      remarkEmbeds,
      [remarkMentions, { names: mentionKey ? mentionKey.split(" ") : [] }],
    ],
  });
}

/** How many parsed sources stay cached; the oldest is dropped past it. */
const markdownTreeLimit = 1000;
/** Total source characters the cache retains; the oldest are dropped past it. */
const markdownSourceBudget = 2_000_000;
/** A longer source is parsed on each render and never retained. */
const markdownSourceMax = 50_000;
const markdownTrees = new Map<string, ReactElement>();
let markdownSourceTotal = 0;

function markdownTreeKey(source: string, mentionKey: string): string {
  return `${mentionKey}\n${source}`;
}

/**
 * The element tree for a source with its tagged handles (space-separated), parsed once and reused,
 * so a list that mounts again, such as a chat shown after another tab, does not parse every
 * message again. Tone, density and embed callbacks come from context, so the tree holds none.
 */
export function cachedMarkdownTree(source: string, mentionKey: string): ReactElement {
  const key = markdownTreeKey(source, mentionKey);
  const cached = markdownTrees.get(key);
  if (cached) return cached;
  const tree = parseMarkdownTree(source, mentionKey);
  if (key.length > markdownSourceMax) return tree;
  while (
    markdownTrees.size >= markdownTreeLimit ||
    markdownSourceTotal + key.length > markdownSourceBudget
  ) {
    const oldest = markdownTrees.keys().next().value;
    if (oldest === undefined) break;
    markdownTrees.delete(oldest);
    markdownSourceTotal -= oldest.length;
  }
  markdownTrees.set(key, tree);
  markdownSourceTotal += key.length;
  return tree;
}

/** Whether a source with its tagged handles (space-separated) holds a cached tree. */
export function hasCachedMarkdownTree(source: string, mentionKey: string): boolean {
  return markdownTrees.has(markdownTreeKey(source, mentionKey));
}

export type MarkdownProps = Omit<ComponentProps<"div">, "children"> & {
  /** Markdown source. Raw HTML shows as text; it is never rendered. */
  children: string;
  /** `document` for notes and previews; `compact` for chat messages. */
  density?: MarkdownDensity;
  /** Defaults to the surrounding `MarkdownToneContext`. */
  tone?: MarkdownTone;
  /** Opens an embedded or referenced note or table; links render as buttons when set. */
  onOpenEmbed?: (path: string) => void;
  /** Downloads the shared file a `[[path]]` reference or a link names; both render as buttons when set. */
  onOpenFile?: (path: string) => void;
  /** Marks embeds that are not reachable. */
  isBrokenEmbed?: (path: string) => boolean;
  /** Handles the message tagged; their `@handle` shows as a mention chip. */
  mentions?: readonly string[];
  /** Reuses the parsed tree across mounts; only for stored sources that are shown again, such as chat messages. */
  cached?: boolean;
};

/** Agent- or operator-written Markdown: notes, messages, Prompt previews. A single line break stays a break; `![[path]]` embeds, `[[path]]` references and tagged `@handles` show as chips. A link whose destination no browser opens shows as its text. */
export function Markdown({
  children,
  density = "document",
  tone: toneProp,
  onOpenEmbed,
  onOpenFile,
  isBrokenEmbed,
  mentions,
  cached = false,
  className,
  ...props
}: MarkdownProps) {
  const inheritedTone = useContext(MarkdownToneContext);
  const tone = toneProp ?? inheritedTone;
  const settings = useMemo(
    () => ({ density, tone, onOpenEmbed, onOpenFile, isBrokenEmbed }),
    [density, tone, onOpenEmbed, onOpenFile, isBrokenEmbed],
  );
  return (
    <div className={cn(root({ density, tone }), className)} {...props}>
      <Settings.Provider value={settings}>
        {(cached ? cachedMarkdownTree : parseMarkdownTree)(children, mentions?.join(" ") ?? "")}
      </Settings.Provider>
    </div>
  );
}
