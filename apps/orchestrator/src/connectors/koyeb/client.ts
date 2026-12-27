import type { Static, TSchema } from "typebox";
import type { FetchFn } from "../../net/http.js";
import { clipRows, joinParts } from "../format.js";
import { decodeResponse, type ConnectorApi } from "../response.js";
import { LOG_LINES_CAP, LOG_LINES_DEFAULT, type LogsQuery, type ServicesQuery } from "./parameters.js";
import {
  AppsResponse,
  DeploymentResponse,
  ErrorBody,
  InstancesResponse,
  LogsResponse,
  OrganizationResponse,
  ServiceResponse,
  ServicesResponse,
  type Deployment,
  type Instance,
  type LogEntry,
  type Service,
} from "./responses.js";

export const API_BASE = "https://app.koyeb.com";
/** The rows one page of a Koyeb list holds, and the most `list_services` shows. */
const PAGE_ROWS = 100;
/** The instances `service_status` shows. */
const INSTANCE_ROWS = 30;
/** The statuses of an instance that has not stopped. */
const LIVE_INSTANCE_STATUSES = ["ALLOCATING", "STARTING", "HEALTHY", "UNHEALTHY", "STOPPING", "ERROR", "SLEEPING"];

export class KoyebError extends Error {
  status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "KoyebError";
    this.status = status;
  }
}

export type KoyebOptions = {
  token: string;
  client: FetchFn;
};

/** Koyeb's API as the client reads its responses. */
const KOYEB: ConnectorApi<typeof ErrorBody> = {
  name: "Koyeb",
  error: (message, status) => new KoyebError(message, status),
  errorBody: ErrorBody,
  errorMessage: (body) => body.message?.trim() || null,
};

/** A Koyeb query: each value sent as text, a list as one parameter per value, an undefined or blank one left out. */
type KoyebQuery = Record<string, string | number | string[] | undefined>;

function koyebUrl(pathName: string, params: KoyebQuery = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    const values = Array.isArray(value) ? value : [value];
    for (const one of values) {
      const text = String(one ?? "").trim();
      if (text) {
        search.append(key, text);
      }
    }
  }
  const encoded = search.toString();
  return encoded ? `${API_BASE}${pathName}?${encoded}` : `${API_BASE}${pathName}`;
}

/** The response of a GET on `pathName`, as `schema` describes it. */
async function koyebGet<T extends TSchema>(
  pathName: string,
  schema: T,
  options: KoyebOptions,
  params: KoyebQuery = {},
): Promise<Static<T>> {
  const response = await options.client(koyebUrl(pathName, params), {
    method: "GET",
    headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json" },
  });
  return decodeResponse(KOYEB, response, schema);
}

/** An id as an argument gives it, trimmed, as one segment of a path. A blank one is refused, naming `field`. */
function idSegment(value: string, field: string): string {
  const id = value.trim();
  if (!id) {
    throw new KoyebError(`${field} is required`);
  }
  return encodeURIComponent(id);
}

/**
 * The name of the token's organization. A rejected token throws. An organization's token reads no
 * account, so the organization is the one its apps belong to: the name is empty when it has no
 * app, or when the organization cannot be read.
 */
export async function ping(options: KoyebOptions): Promise<string> {
  const payload = await koyebGet("/v1/apps", AppsResponse, options, { limit: 1 });
  const organizationId = payload.apps?.[0]?.organization_id?.trim();
  if (!organizationId) {
    return "";
  }
  const pathName = `/v1/organizations/${encodeURIComponent(organizationId)}`;
  try {
    return (await koyebGet(pathName, OrganizationResponse, options)).organization?.name?.trim() ?? "";
  } catch (error) {
    if (error instanceof KoyebError) {
      return "";
    }
    throw error;
  }
}

/** The name of each app of the organization, by its id. */
async function appNames(options: KoyebOptions): Promise<Map<string, string>> {
  const payload = await koyebGet("/v1/apps", AppsResponse, options, { limit: PAGE_ROWS });
  const names = new Map<string, string>();
  for (const app of payload.apps ?? []) {
    if (app.id && app.name) {
      names.set(app.id, app.name);
    }
  }
  return names;
}

/** A service as its app names it: `app/service`, or its own name when its app has none. */
function qualifiedName(service: Service, apps: ReadonlyMap<string, string>): string {
  const app = apps.get(service.app_id ?? "");
  return app ? `${app}/${service.name ?? ""}` : (service.name ?? "");
}

/** `list_services`: the organization's services, a row each. */
export async function listServices(query: ServicesQuery, options: KoyebOptions): Promise<string> {
  const [payload, apps] = await Promise.all([
    koyebGet("/v1/services", ServicesResponse, options, { limit: PAGE_ROWS, name: query.name }),
    appNames(options),
  ]);
  const rows = (payload.services ?? []).map((service) =>
    joinParts(service.id, qualifiedName(service, apps), service.type, service.status),
  );
  return clipRows(rows, PAGE_ROWS);
}

/** What Koyeb says about a status, on one line; empty when it says nothing. */
function messageLine(messages: readonly string[] | null | undefined): string {
  return (messages ?? [])
    .map((message) => message.trim())
    .filter(Boolean)
    .join("; ");
}

function deploymentRow(deployment: Deployment, role: string): string {
  return joinParts(
    `${role} deployment`,
    deployment.id,
    deployment.status,
    deployment.created_at,
    messageLine(deployment.messages),
  );
}

function instanceRow(instance: Instance): string {
  const replica = instance.replica_index ?? null;
  return joinParts(
    instance.id,
    instance.status,
    instance.region,
    replica === null ? "" : `replica ${replica}`,
    instance.created_at,
    messageLine(instance.messages),
  );
}

async function deployment(id: string, options: KoyebOptions): Promise<Deployment> {
  const pathName = `/v1/deployments/${idSegment(id, "deployment_id")}`;
  return (await koyebGet(pathName, DeploymentResponse, options)).deployment;
}

/** The deployments a service's status shows, a row each: the active one, and the latest one while it differs. */
async function deploymentRows(active: string, latest: string, options: KoyebOptions): Promise<string[]> {
  const shown = [
    { id: active, role: "active" },
    { id: latest === active ? "" : latest, role: "latest" },
  ].filter((one) => one.id);
  return Promise.all(shown.map(async (one) => deploymentRow(await deployment(one.id, options), one.role)));
}

/** The instances of deployment `id` that have not stopped, a row each; none without a deployment. */
async function instanceRows(id: string, options: KoyebOptions): Promise<string[]> {
  if (!id) {
    return [];
  }
  const payload = await koyebGet("/v1/instances", InstancesResponse, options, {
    deployment_id: id,
    statuses: LIVE_INSTANCE_STATUSES,
    limit: PAGE_ROWS,
  });
  return (payload.instances ?? []).map(instanceRow);
}

/**
 * `service_status`: the service, its active deployment, the latest one while it differs, and the
 * instances of the deployment it runs that have not stopped.
 */
export async function serviceStatus(serviceId: string, options: KoyebOptions): Promise<string> {
  const pathName = `/v1/services/${idSegment(serviceId, "service_id")}`;
  const service = (await koyebGet(pathName, ServiceResponse, options)).service;
  const active = service.active_deployment_id?.trim() ?? "";
  const latest = service.latest_deployment_id?.trim() ?? "";
  const [deployments, instances] = await Promise.all([
    deploymentRows(active, latest, options),
    instanceRows(active || latest, options),
  ]);
  return [
    joinParts("service", service.id, service.name, service.type, service.status, messageLine(service.messages)),
    ...deployments,
    instances.length ? `instances:\n${clipRows(instances, INSTANCE_ROWS)}` : "no running instances",
  ].join("\n");
}

function logRow(entry: LogEntry): string {
  return joinParts(entry.created_at, entry.labels?.stream, entry.msg?.trimEnd());
}

/** The lines a `logs` call returns for its `limit`: the default when it is absent, kept between 1 and the cap. */
function logLines(limit: number | undefined): number {
  return Math.max(1, Math.min(LOG_LINES_CAP, limit ?? LOG_LINES_DEFAULT));
}

/** What a `logs` response reads as: its lines oldest first, then a note when the period holds earlier ones. */
export function formatLogs(payload: LogsResponse): string {
  const rows = (payload.data ?? []).map(logRow).filter(Boolean).reverse();
  if (!rows.length) {
    return "no log lines";
  }
  return payload.pagination?.has_more ? `earlier lines not shown\n${rows.join("\n")}` : rows.join("\n");
}

/**
 * The deployment whose build a `logs` call that names none reads: the latest one of service
 * `serviceId`. Koyeb keeps build logs by deployment, so a call that names no service is refused.
 */
async function builtDeployment(serviceId: string | undefined, options: KoyebOptions): Promise<string> {
  if (!serviceId) {
    throw new KoyebError("build logs need service_id or deployment_id");
  }
  const pathName = `/v1/services/${idSegment(serviceId, "service_id")}`;
  const service = (await koyebGet(pathName, ServiceResponse, options)).service;
  const id = service.latest_deployment_id?.trim() || service.active_deployment_id?.trim();
  if (!id) {
    throw new KoyebError("the service has no deployment");
  }
  return id;
}

/** `logs`: the most recent lines of a service, a deployment or an instance over a period, oldest first. */
export async function logs(query: LogsQuery, options: KoyebOptions): Promise<string> {
  const target = {
    service_id: query.service_id?.trim(),
    deployment_id: query.deployment_id?.trim(),
    instance_ids: query.instance_id?.trim(),
  };
  if (!target.service_id && !target.deployment_id && !target.instance_ids) {
    throw new KoyebError("service_id, deployment_id, or instance_id is required");
  }
  if (query.type === "build" && !target.deployment_id) {
    target.deployment_id = await builtDeployment(target.service_id, options);
  }
  const payload = await koyebGet("/v1/streams/logs/query", LogsResponse, options, {
    ...target,
    type: query.type ?? "runtime",
    streams: query.stream,
    text: query.text,
    start: query.start,
    end: query.end,
    order: "desc",
    limit: logLines(query.limit),
  });
  return formatLogs(payload);
}
