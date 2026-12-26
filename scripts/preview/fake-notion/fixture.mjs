// What the sidecar, the seed and the smoke test agree on: the fake host, the seeded logins, and the
// pages the fake workspace starts with.

/** The host the proxy answers itself; `.invalid` never resolves, so nothing else can. */
export const FAKE_NOTION_HOST = "notion.fake.invalid";
export const FAKE_NOTION_URL = `http://${FAKE_NOTION_HOST}/mcp`;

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
