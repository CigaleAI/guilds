import { ChevronRight } from "lucide-react";
import { useState } from "react";
import type { InboxRequest } from "../../api/types/requests";
import { ObjectiveChip } from "../../app/ObjectiveChip";
import { IconButton } from "@guildsrun/ui";
import {
  bannerLead,
  nextSelection,
  questionPreview,
  selectedRequest,
  type RequestSelection,
} from "./requests";

type RequestBannerProps = {
  /** The guild's open requests that wait for the viewer's answer, the oldest first. */
  requests: readonly InboxRequest[];
  /** Brings the operator to the request's question, with its answer field ready. */
  onOpen: (request: InboxRequest) => void;
};

/**
 * One row pinned above the group chat's log while requests wait for the viewer's answer. It shows
 * one request at a time, with the objective its question is linked to, the oldest first, keeps the one chosen as others arrive, and moves to the
 * next when the chosen one closes. With none it shows nothing.
 */
export function RequestBanner({ requests, onOpen }: RequestBannerProps) {
  const [selection, setSelection] = useState<RequestSelection | null>(null);
  const selected = selectedRequest(requests, selection);
  if (!selected) return null;
  const position = requests.indexOf(selected);

  const open = (choice: RequestSelection, request: InboxRequest) => {
    setSelection(choice);
    onOpen(request);
  };
  const openNext = () => {
    const next = nextSelection(requests, selected.id);
    const request = next ? requests[next.index] : undefined;
    if (next && request) open(next, request);
  };

  return (
    <div
      role="region"
      aria-label="Requests awaiting your answer"
      className="flex shrink-0 items-center gap-2 bg-signal-wash px-4 py-1.5 text-sm md:px-10"
    >
      <button
        type="button"
        title="Go to this question"
        onClick={() => open({ id: selected.id, index: position }, selected)}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-0.5 text-left"
      >
        <span className="shrink-0 font-semibold">{bannerLead(requests.length)}</span>
        <span className="max-w-32 shrink-0 truncate font-semibold text-fg-2">
          {selected.agent?.name ?? selected.agent_name}
        </span>
        <span aria-hidden className="shrink-0 text-muted">
          ·
        </span>
        <span className="min-w-0 flex-1 truncate text-fg-2">
          {questionPreview(selected.question)}
        </span>
      </button>
      {selected.objective_id ? (
        <ObjectiveChip
          objective={{ guild_id: selected.guild_id, id: selected.objective_id }}
          title={selected.objective_title}
          className="max-w-48 shrink-0 self-center"
        />
      ) : null}
      {requests.length > 1 ? (
        <>
          <span className="shrink-0 font-mono text-xs text-muted">
            {position + 1}/{requests.length}
          </span>
          <IconButton
            icon={ChevronRight}
            label="Next request"
            variant="ghost"
            size={24}
            onClick={openNext}
          />
        </>
      ) : null}
    </div>
  );
}
