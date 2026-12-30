import { createHash, createHmac } from "node:crypto";
import type { InstanceId } from "../lib/instance-ids.js";

/** The variable `execd`, a container's command daemon, reads the token it requires from. */
export const DAEMON_TOKEN_ENV = "EXECD_ACCESS_TOKEN";
/** The header a request to the daemon, or to a port it proxies, carries the token in. */
export const DAEMON_TOKEN_HEADER = "X-EXECD-ACCESS-TOKEN";

/**
 * The token a container's command daemon requires. It is derived, not stored: from the sandbox
 * server's API key, which already runs commands in every container of that server and which no
 * container holds, and from the ids of the install and of the instance the container runs, so one
 * container's token opens no other's daemon, that of the same instance in a copy of the database
 * included.
 */
export function daemonToken(apiKey: string, installId: string, instanceId: InstanceId): string {
  return createHmac("sha256", apiKey).update(`guilds.execd-access-token.v2:${installId}:${instanceId}`).digest("hex");
}

/** A token as a label value, which tells whether a container was created with it and does not reveal it. */
export function daemonTokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}
