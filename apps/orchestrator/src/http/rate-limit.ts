import rateLimit from "@fastify/rate-limit";
import type { FastifyRequest } from "fastify";
import type { RouteApp, RouteDeps } from "./deps.js";
import { HttpError } from "./errors.js";
import { signedInUserOrNull } from "./identity.js";

/** How many changes one caller makes to an agent's instances on one route in a window. */
export const INSTANCE_CHANGE_LIMIT = { max: 10, timeWindowMs: 60_000 };

/** The options a route names to be limited: its bucket per caller, checked before its handler. */
export type RouteRateLimit = {
  config: { rateLimit: { max: number; timeWindow: number; keyGenerator: (request: FastifyRequest) => Promise<string> } };
};

/**
 * Registers the limiter for routes that ask for it, and returns the options that limit a route to
 * `INSTANCE_CHANGE_LIMIT` per signed-in user (per address for a caller nobody signed in as). The
 * check runs as the request arrives, so a refused request reaches no handler and changes nothing;
 * it answers 429 with the seconds to wait.
 */
export async function instanceChangeLimit(app: RouteApp, deps: RouteDeps): Promise<RouteRateLimit> {
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) =>
      new HttpError(429, `too many changes to this agent's instances; retry in ${Math.ceil(context.ttl / 1000)}s`),
  });
  const keyGenerator = async (request: FastifyRequest): Promise<string> => {
    const user = await signedInUserOrNull(deps.db, request, deps);
    return user ? `user:${user.id}` : `address:${request.ip}`;
  };
  return {
    config: {
      rateLimit: { max: INSTANCE_CHANGE_LIMIT.max, timeWindow: INSTANCE_CHANGE_LIMIT.timeWindowMs, keyGenerator },
    },
  };
}
