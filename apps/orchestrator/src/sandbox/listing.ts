import { listerOf, type ListMatches, type SandboxFilter, type SandboxInfo, type SandboxManagerHandle } from "./sdk.js";

/** What a caller of `listSandboxes` asks for: the sandboxes in these states that carry these labels. */
export type SandboxMatch = Pick<SandboxFilter, "states" | "metadata">;

/** How many sandboxes `listSandboxes` asks for at a time. */
const LIST_PAGE_SIZE = 100;

/**
 * How many times one listing goes back for the sandboxes a removal moved. Sandboxes that keep
 * going while others come would send it back without end: past this many, it reads on to the end.
 */
const LIST_STEPS_BACK = 16;

/** How many sandboxes match in all, as a page says it; undefined when it does not. */
function totalOf({ pagination }: ListMatches): number | undefined {
  return pagination?.totalItems ?? pagination?.total_items;
}

/** Whether a page says another follows it. */
function hasPageAfter({ pagination }: ListMatches): boolean {
  return pagination?.hasNextPage ?? pagination?.has_next_page ?? false;
}

/**
 * The page to read after `page`, null once the list is read. `fell` is by how much the total fell
 * since the page read before: a sandbox moved at most that many places towards the start.
 */
function pageAfter(page: number, fell: number, hasNext: boolean): number | null {
  if (fell > 0 && page > 1) {
    return Math.max(1, page - Math.ceil(fell / LIST_PAGE_SIZE));
  }
  return hasNext ? page + 1 : null;
}

/**
 * Every sandbox the manager lists for `match`, each once, under whichever spelling its answers
 * use; one removed meanwhile may still be among them. The server makes the list anew for each
 * page, the newest first. A creation between two pages moves sandboxes onto a later page, where
 * they are listed again. A removal moves them onto an earlier one, already read, and the total
 * falls by at least as many places as any of them moved: the list is read again from that far
 * back, `LIST_STEPS_BACK` times at most. A listing that went back that often, or whose server
 * gives no total, can leave out a sandbox a removal moved.
 */
export async function listSandboxes(manager: SandboxManagerHandle, match: SandboxMatch): Promise<SandboxInfo[]> {
  const list = listerOf(manager);
  const listed = new Map<string, SandboxInfo>();
  let total = 0;
  let stepsBack = 0;
  let page: number | null = 1;
  while (page !== null) {
    const matches = await list({ ...match, page, pageSize: LIST_PAGE_SIZE });
    for (const info of matches.sandbox_infos ?? matches.sandboxInfos ?? matches.items ?? []) {
      listed.set(info.id, info);
    }
    const matching = totalOf(matches) ?? total;
    const fell = stepsBack < LIST_STEPS_BACK ? total - matching : 0;
    const next = pageAfter(page, fell, hasPageAfter(matches));
    if (next !== null && next <= page) {
      stepsBack += 1;
    }
    page = next;
    total = matching;
  }
  return [...listed.values()];
}
