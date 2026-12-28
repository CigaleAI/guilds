// The fake Notion's authorization server, as the orchestrator's OAuth sign-in uses one: discovery,
// client registration, a sign-in page where the operator picks a workspace, and the token endpoint.
// It issues no refresh token, so a token that is taken back ends its login's sign-in.

import { createHash, randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import { FAKE_NOTION_URL, WORKSPACES } from "./fixture.mjs";

const ISSUER = new URL(FAKE_NOTION_URL).origin;

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function signInPage(params) {
  const links = WORKSPACES.map(({ id }) => {
    const query = new URLSearchParams(params);
    query.set("workspace", id);
    return `<li><a href="?${query}">${id}</a></li>`;
  });
  return `<!doctype html><title>Fake Notion sign-in</title>
<h1>Sign in to the fake Notion</h1>
<p>Choose the workspace the login is for:</p>
<ul>${links.join("")}</ul>`;
}

/**
 * The authorization server that adds the tokens it issues to `tokens`, each with its workspace.
 * `handle` answers the orchestrator on the fake's own host; `authorize` answers the operator's
 * browser, at `<publicUrl>/authorize`.
 */
export function fakeAuthorizationServer(tokens, publicUrl) {
  const redirectUris = new Map();
  const grants = new Map();

  function redeem(form) {
    const grant = grants.get(form.get("code"));
    grants.delete(form.get("code"));
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    const matches =
      form.get("grant_type") === "authorization_code" &&
      grant?.client_id === form.get("client_id") &&
      grant.redirect_uri === form.get("redirect_uri") &&
      grant.code_challenge === challenge;
    return matches ? grant.workspace : null;
  }

  const routes = {
    "GET /.well-known/oauth-protected-resource/mcp": (_req, res) =>
      sendJson(res, 200, { resource: FAKE_NOTION_URL, authorization_servers: [ISSUER] }),
    "GET /.well-known/oauth-authorization-server": (_req, res) =>
      sendJson(res, 200, {
        issuer: ISSUER,
        authorization_endpoint: `${publicUrl}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        registration_endpoint: `${ISSUER}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      }),
    "POST /register": async (req, res) => {
      const { redirect_uris } = JSON.parse(await text(req));
      const client_id = randomUUID();
      redirectUris.set(client_id, redirect_uris);
      sendJson(res, 201, { client_id, redirect_uris });
    },
    "POST /token": async (req, res) => {
      const workspace = redeem(new URLSearchParams(await text(req)));
      if (workspace === null) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      const access_token = randomUUID();
      tokens.set(access_token, workspace);
      sendJson(res, 200, { access_token, token_type: "Bearer", workspace_id: workspace });
    },
  };

  return {
    handle(req, res) {
      const route = `${req.method} ${new URL(req.url, ISSUER).pathname}`;
      return Object.hasOwn(routes, route) ? routes[route](req, res) : sendJson(res, 404, { error: "not_found" });
    },
    /** Shows the sign-in page, and once a workspace is picked sends the browser back with a code for it. */
    authorize(req, res) {
      const params = new URL(req.url, ISSUER).searchParams;
      const { client_id, redirect_uri, state, code_challenge, workspace } = Object.fromEntries(params);
      if (!redirectUris.get(client_id)?.includes(redirect_uri)) {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      if (!WORKSPACES.some(({ id }) => id === workspace)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(signInPage(params));
        return;
      }
      const code = randomUUID();
      grants.set(code, { client_id, redirect_uri, code_challenge, workspace });
      const back = new URL(redirect_uri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", state);
      res.writeHead(302, { location: back.href }).end();
    },
  };
}
