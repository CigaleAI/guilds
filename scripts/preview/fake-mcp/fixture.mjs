// What the sidecar, the seed and the check agree on: the fake host, the seeded login and agent, and
// the names of the connector's tool and of the model.

export const FAKE_MCP_PORT = 8082;

/** The host the fake's own Compose network names it by; `.invalid` resolves nowhere else. */
export const FAKE_MCP_HOST = "test-rotating.invalid";
export const FAKE_MCP_URL = `http://${FAKE_MCP_HOST}:${FAKE_MCP_PORT}/mcp`;

export const CONNECTOR_SLUG = "test_rotating";
export const CONNECTOR_NAME = "test-rotating";
export const CONNECTION_ID = "conn_previewrotating";
export const ACCOUNT_HINT = "test-rotating-account";
export const OAUTH_CLIENT_ID = "test-rotating-client";

export const TOOL_NAME = "test-echo";
/** What an answered call gives: a refused call's error, or a result. */
export const TOOL_MODES = ["failure", "result"];

export const FAKE_MODEL = "fake-model";
export const AGENT_NAME = "test-rotating-agent";
