import { useMemo, useState } from "react";
import {
  studioKeys,
  useDecideEdit,
  useDecideStudioNotionWrite,
  useDraftAction,
  usePostStudioMessage,
  useResolveStudioLogin,
} from "../../api/queries/studio";
import type { StudioDraft, StudioMessage, StudioSession } from "../../api/types/studio";
import { toast } from "@guildsrun/ui";
import { isTurnReady } from "../coach/decisions";
import { useCarryOnWhenSettled } from "../coach/useCarryOnWhenSettled";
import { useReadSinceMount } from "../coach/useReadSinceMount";
import { turnProposals, type Proposal } from "./pendingModel";

/** The coach's open turn, and how the operator answers it from anywhere in the workspace. */
export type Approvals = {
  /** Every request of the latest turn, decided or not. */
  proposals: Proposal[];
  /** The requests still waiting on the operator. */
  open: Proposal[];
  drafts: readonly StudioDraft[];
  granted: readonly string[];
  /** Whether answers can be given now: the session is live and the coach is not writing. */
  live: boolean;
  busy: boolean;
  /** Applies, grants, publishes or allows one request; or declines or discards it. */
  decide: (proposal: Proposal, accept: boolean) => Promise<void>;
  /**
   * Applies every open request that may go with others; returns how many it left, and rejects at
   * the first one refused.
   */
  applyAll: () => Promise<number>;
  /** Declines every open request; rejects at the first one refused. */
  declineAll: () => Promise<void>;
  /** Whether a request of the turn is decided and none is open or sending, so the coach can be carried on. */
  ready: boolean;
  carryOn: () => void;
  replying: boolean;
};

/** What the turn's requests and their answers are read from. */
type ApprovalInputs = {
  session: StudioSession | undefined;
  messages: readonly StudioMessage[] | undefined;
  drafts: readonly StudioDraft[] | undefined;
  /** Whether all three were read since the page opened, and none is being read again. */
  loaded: boolean;
};

/** Whether the session, its messages and its drafts were each read since the page opened, and none is being read again. */
export function useApprovalInputsRead(sessionId: string): boolean {
  const sessionRead = useReadSinceMount(studioKeys.studio(sessionId));
  const messagesRead = useReadSinceMount(studioKeys.studioMessages(sessionId));
  const draftsRead = useReadSinceMount(studioKeys.studioDrafts(sessionId));
  return sessionRead && messagesRead && draftsRead;
}

/**
 * One set of answers for the whole workspace: a request decided in the tray, a tab, the chat or
 * the Logins popover counts the same, and the coach continues as soon as the last one is decided.
 */
export function useApprovals(
  sessionId: string,
  { session, messages, drafts, loaded }: ApprovalInputs,
): Approvals {
  const decideEdit = useDecideEdit(sessionId);
  const resolveLogin = useResolveStudioLogin(sessionId);
  const draftAction = useDraftAction(sessionId);
  const decideWrite = useDecideStudioNotionWrite(sessionId);
  const post = usePostStudioMessage(sessionId);
  const [settling, setSettling] = useState(false);
  const allDrafts = drafts ?? noDrafts;
  const granted = session?.granted_connection_ids ?? noGrants;
  const proposals = useMemo(
    () => turnProposals(messages ?? [], allDrafts, granted),
    [messages, allDrafts, granted],
  );
  const open = proposals.filter((proposal) => proposal.state === "open");
  const ready = isTurnReady(proposals);
  const live = session?.status === "active" && session.generation_state === "idle";
  const carryOn = () =>
    post.mutate(
      { continuation: true },
      {
        onError: (error) =>
          toast({ kind: "error", title: "Couldn't message the coach", description: error.message }),
      },
    );
  useCarryOnWhenSettled(
    { key: proposals[0]?.seq ?? null, open: open.length, ready },
    live && !post.isPending,
    carryOn,
    loaded,
  );

  const decide = async (proposal: Proposal, accept: boolean) => {
    const widget = proposal.widget;
    if (widget.kind === "draft") {
      const draftId = proposal.draft?.id ?? widget.draft_id;
      await draftAction.mutateAsync({ draftId, action: accept ? "publish" : "discard" });
    } else if (widget.kind === "access") {
      await resolveLogin.mutateAsync({ seq: proposal.seq, decision: accept ? "grant" : "decline" });
    } else if (widget.kind === "notion_write") {
      const decision = accept ? "allow_once" : "decline";
      await decideWrite.mutateAsync({ seq: proposal.seq, decision });
    } else {
      await decideEdit.mutateAsync({ seq: proposal.seq, decision: accept ? "apply" : "decline" });
    }
  };
  const settleEach = async (targets: Proposal[], accept: boolean) => {
    setSettling(true);
    try {
      for (const proposal of targets) await decide(proposal, accept);
    } finally {
      setSettling(false);
    }
  };

  return {
    proposals,
    open,
    drafts: allDrafts,
    granted,
    live,
    busy:
      settling ||
      [decideEdit, resolveLogin, draftAction, decideWrite].some((answer) => answer.isPending),
    decide,
    applyAll: async () => {
      const [alone, together] = partition(open, (proposal) => proposal.alone);
      await settleEach(together, true);
      return alone.length;
    },
    declineAll: () => settleEach(open, false),
    ready,
    carryOn,
    replying: post.isPending,
  };
}

const noDrafts: readonly StudioDraft[] = [];
const noGrants: readonly string[] = [];

function partition<T>(items: readonly T[], test: (item: T) => boolean): [T[], T[]] {
  return [items.filter(test), items.filter((item) => !test(item))];
}
