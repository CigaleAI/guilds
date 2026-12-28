// What the sidecar, the seed and the smoke test agree on: the fake host, the seeded logins, and the
// workspaces with the pages each starts with.

/**
 * The fake's host. The proxy answers it itself, and the orchestrator's OAuth requests, which use no
 * proxy, reach it by its alias on the preview's own network. `.invalid` never resolves anywhere else.
 */
export const FAKE_NOTION_HOST = "notion.fake.invalid";
export const FAKE_NOTION_PORT = 8084;
export const FAKE_NOTION_URL = `http://${FAKE_NOTION_HOST}:${FAKE_NOTION_PORT}/mcp`;

/** The organisation's login of the platform's Notion connector. */
export const NOTION_CONNECTION_ID = "conn_previewfakenotion";
/** The organisation's login of its own server that is only named Notion. */
export const SPOOF_CONNECTION_ID = "conn_previewspoofnotion";

export const COACH_MODEL = "fake-coach";

export const PARENT_PAGE_ID = "7e570000-0000-4000-8000-000000000001";
export const NOTES_PAGE_ID = "7e570000-0000-4000-8000-000000000002";

export const SEEDED_PAGES = [
  {
    id: PARENT_PAGE_ID,
    title: "test-preview-parent",
    parent_id: null,
    content: "The parent page of the preview's fake Notion workspace.",
  },
  {
    id: NOTES_PAGE_ID,
    title: "test-preview-notes",
    parent_id: PARENT_PAGE_ID,
    content: "A page to append to.",
  },
];

/** The workspace the seeded logins are for. */
export const WORKSPACE_ID = "test-fake-workspace";
/** The workspace a login can be connected to instead. */
export const OTHER_WORKSPACE_ID = "test-fake-workspace-b";
export const OTHER_PARENT_PAGE_ID = "7e570000-0000-4000-8000-0000000000b1";

export const WORKSPACES = [
  { id: WORKSPACE_ID, pages: SEEDED_PAGES },
  {
    id: OTHER_WORKSPACE_ID,
    pages: [
      {
        id: OTHER_PARENT_PAGE_ID,
        title: "test-preview-parent-b",
        parent_id: null,
        content: "The parent page of the second fake Notion workspace.",
      },
    ],
  },
];
