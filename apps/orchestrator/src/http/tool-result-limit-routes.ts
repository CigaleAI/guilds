import { Type } from "typebox";
import { OPEN_POLICY } from "../policy/index.js";
import {
  listOrgToolResultLimits,
  removeToolResultLimit,
  setToolResultLimit,
} from "../tool-result-limits/service.js";
import type { AppDeps, RouteApp } from "./deps.js";
import { currentUser } from "./identity.js";
import { OrgParams } from "./params.js";

/** The path of an organisation's limit for one catalog entry: the entry's kind, and its name as a binding names it. */
const LimitParams = Type.Object({ org_id: Type.String(), kind: Type.String(), id: Type.String() });

/** A limit to set, in bytes. */
const LimitBody = Type.Object({ max_bytes: Type.Number() });

/**
 * An organisation's tool result limits: its own, which its settings route changes, and the one it
 * sets for a native tool, a connector, or one tool of a connector. Members read them; owners and
 * admins change them.
 */
export async function registerToolResultLimitRoutes(app: RouteApp, deps: AppDeps): Promise<void> {
  const { db } = deps;
  const policy = deps.policy ?? OPEN_POLICY;

  app.get("/api/orgs/:org_id/tool-result-limits", { schema: { params: OrgParams } }, async (request) => {
    const user = await currentUser(db, request, deps);
    return listOrgToolResultLimits(db, user, request.params.org_id);
  });

  app.put(
    "/api/orgs/:org_id/tool-result-limits/:kind/:id",
    { schema: { params: LimitParams, body: LimitBody } },
    async (request) => {
      const user = await currentUser(db, request, deps);
      const { org_id: orgId, kind, id } = request.params;
      return setToolResultLimit({ db, policy }, user, { orgId, kind, id }, request.body.max_bytes);
    },
  );

  app.delete(
    "/api/orgs/:org_id/tool-result-limits/:kind/:id",
    { schema: { params: LimitParams } },
    async (request, reply) => {
      const user = await currentUser(db, request, deps);
      const { org_id: orgId, kind, id } = request.params;
      await removeToolResultLimit(db, user, { orgId, kind, id });
      return reply.code(204).send();
    },
  );
}
