import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon, Popover, PopoverContent, PopoverTrigger } from "@guildsrun/ui";
import { useMediaQuery, wideScreen } from "../../app/media";

type SidebarFlyoutProps = {
  label: string;
  summary: ReactNode;
  previewOnHover?: boolean;
  children: ReactNode;
};

/** A click keeps the list open. A mouse preview lets the pointer cross the gap without moving focus. */
export function SidebarFlyout({ label, summary, previewOnHover, children }: SidebarFlyoutProps) {
  const wide = useMediaQuery(wideScreen);
  const [mode, setMode] = useState<"closed" | "preview" | "open">("closed");
  const timer = useRef<number | undefined>(undefined);
  const panel = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const focusFirst = () => panel.current?.querySelector<HTMLElement>("a, button:enabled")?.focus();
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);

  const leave = () => {
    cancel();
    if (mode === "preview") timer.current = window.setTimeout(() => setMode("closed"), 280);
  };

  return (
    <Popover
      open={mode !== "closed"}
      onOpenChange={(open) => {
        cancel();
        if (open) restoreFocus.current = true;
        setMode(open ? "open" : "closed");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-sm font-semibold hover:bg-paper data-[state=open]:bg-paper"
          onPointerEnter={(event) => {
            cancel();
            if (previewOnHover && wide && mode === "closed" && event.pointerType === "mouse") {
              timer.current = window.setTimeout(() => {
                if (document.activeElement?.closest("[data-sidebar-flyout]")) return;
                restoreFocus.current = false;
                setMode("preview");
              }, 200);
            }
          }}
          onPointerLeave={leave}
          onClick={(event) => {
            if (mode !== "preview") return;
            event.preventDefault();
            cancel();
            setMode("open");
            restoreFocus.current = true;
            focusFirst();
          }}
        >
          {summary}
          <Icon icon={ChevronRight} size={14} className="text-muted" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={panel}
        data-sidebar-flyout=""
        aria-label={label}
        side={wide ? "right" : "bottom"}
        align="start"
        sideOffset={wide ? 12 : 4}
        className="max-h-[min(75dvh,var(--radix-popover-content-available-height))] max-w-[calc(100vw-1rem)] gap-1 overflow-y-auto p-2"
        onPointerEnter={cancel}
        onPointerLeave={leave}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (mode === "open") focusFirst();
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocus.current) event.preventDefault();
        }}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("a, button"))
            setMode("closed");
        }}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
