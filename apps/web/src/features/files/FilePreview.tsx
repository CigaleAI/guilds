import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { File, FileAudio, FileImage, FileText, FileVideo, Table2 } from "lucide-react";
import { Icon } from "@guildsrun/ui";
import Papa from "papaparse";
import { fileBlob } from "../../api/files";
import type { FileItem } from "../../api/types/files";
import { isUnreached } from "../access/listedItems";
import { fileKind } from "./fileView";

const icons = {
  Images: FileImage,
  Audio: FileAudio,
  Video: FileVideo,
  PDF: FileText,
  Text: FileText,
  CSV: Table2,
  Other: File,
};
type Kind = keyof typeof icons;

function canPreview(item: FileItem, thumbnail: boolean, kind: Kind) {
  return (
    !isUnreached(item) &&
    kind !== "Other" &&
    item.bytes <= (thumbnail ? 2 : 32) * 1024 * 1024 &&
    (!thumbnail || kind === "Images")
  );
}

type PreviewProps = { item: FileItem; thumbnail?: boolean };
export function FilePreview({ item, thumbnail = false }: PreviewProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const kind = fileKind(item);

  const allowed = canPreview(item, thumbnail, kind);
  useEffect(() => {
    if (!thumbnail || !allowed || !ref.current || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver((entries) =>
      setVisible(Boolean(entries[0]?.isIntersecting)),
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [thumbnail, allowed]);
  const enabled = allowed && (!thumbnail || visible);
  const fallback = <Icon icon={icons[kind]} size={thumbnail ? 20 : 24} className="text-muted" />;
  const content = enabled ? (
    <LoadedPreview item={item} thumbnail={thumbnail} kind={kind} fallback={fallback} />
  ) : (
    fallback
  );
  if (thumbnail)
    return (
      <span
        ref={ref}
        className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-md bg-well"
      >
        {content}
      </span>
    );
  if (enabled) return content;
  return <div className={box}>{fallback}No preview available</div>;
}
const box =
  "flex min-h-32 shrink-0 flex-col items-center justify-center gap-2 overflow-hidden rounded-lg bg-well p-2 text-xs text-muted";
type LoadedProps = { item: FileItem; thumbnail: boolean; kind: Kind; fallback: React.ReactNode };
function LoadedPreview({ item, thumbnail, kind, fallback }: LoadedProps) {
  const [failed, setFailed] = useState(false);
  const query = useQuery({
    queryKey: ["file-preview", item.id, item.version],
    queryFn: ({ signal }) => fileBlob(item.id, signal),
    staleTime: Infinity,
    gcTime: 15000,
    retry: false,
  });
  const content =
    query.data && !failed ? (
      <PreviewContent blob={query.data} kind={kind} thumbnail={thumbnail} fail={setFailed} />
    ) : (
      fallback
    );
  if (thumbnail) return content;
  return (
    <div className={box}>
      {content}
      {failed || query.isError
        ? "Preview unavailable"
        : query.isPending
          ? "Loading preview…"
          : null}
    </div>
  );
}

type ContentProps = { blob: Blob; kind: Kind; thumbnail: boolean; fail: (value: boolean) => void };
function PreviewContent(props: ContentProps) {
  if (props.kind === "PDF") return <PdfPage {...props} />;
  if (props.kind === "Text" || props.kind === "CSV") return <Excerpt {...props} />;
  return <Media {...props} />;
}

function Media({ blob, kind, thumbnail, fail }: ContentProps) {
  const ref = useRef<HTMLImageElement | HTMLMediaElement | null>(null);
  useEffect(() => {
    const src = URL.createObjectURL(blob);
    if (ref.current) ref.current.src = src;
    return () => URL.revokeObjectURL(src);
  }, [blob]);

  const props = {
    ref: (node: HTMLImageElement | HTMLMediaElement | null) => {
      ref.current = node;
    },
    onError: () => fail(true),
  };
  if (kind === "Audio") return <audio controls className="w-full" {...props} />;
  if (kind === "Video")
    return <video controls playsInline className="max-h-80 w-full" {...props} />;
  return (
    <img
      alt=""
      className={thumbnail ? "size-8 object-cover" : "max-h-80 max-w-full object-contain"}
      {...props}
    />
  );
}

function Excerpt({ blob, kind, fail }: ContentProps) {
  const [text, setText] = useState("");
  useEffect(() => {
    void blob
      .slice(0, 16384)
      .text()
      .then(setText, () => fail(true));
  }, [blob, fail]);
  if (kind === "Text")
    return (
      <pre className="max-h-72 w-full overflow-auto whitespace-pre-wrap break-all p-1 text-fg">
        {text}
        {blob.size > 16384 ? "…" : ""}
      </pre>
    );
  const rows = Papa.parse<string[]>(text, { preview: 8, skipEmptyLines: true }).data;
  return (
    <div className="max-h-72 w-full overflow-auto">
      <table className="w-full text-left text-fg">
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b border-line first:font-semibold">
              {row.slice(0, 20).map((cell, j) => (
                <td key={j} className="max-w-48 truncate px-2 py-1" title={cell}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PdfPage({ blob, fail }: ContentProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    let task: import("pdfjs-dist").PDFDocumentLoadingTask | undefined;
    async function render() {
      const [pdf, worker, data] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        blob.arrayBuffer(),
      ]);
      if (cancelled) return;
      pdf.GlobalWorkerOptions.workerSrc = worker.default;
      task = pdf.getDocument({ data, maxImageSize: 16000000 });
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const canvas = ref.current;
      if (cancelled || !canvas) return;
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 900 / Math.max(size.width, size.height) });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvas, viewport }).promise;
    }
    void render().catch(() => {
      if (!cancelled) fail(true);
      return null;
    });
    return () => {
      cancelled = true;
      void task?.destroy();
    };
  }, [blob, fail]);
  return (
    <canvas ref={ref} aria-label="First page" className="max-h-96 max-w-full object-contain" />
  );
}
