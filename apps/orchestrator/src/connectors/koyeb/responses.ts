import { Type, type Static, type TSchema } from "typebox";

// The Koyeb responses the tools read, each field as Koyeb sends it: a field with no value may
// come as null or be left out. Each object keeps the fields Koyeb sends beyond the ones named.

/** Text Koyeb sends, sends as null, or leaves out. */
const Text = Type.Optional(Type.Union([Type.String(), Type.Null()]));

function Nullable<T extends TSchema>(schema: T) {
  return Type.Optional(Type.Union([schema, Type.Null()]));
}

/** What Koyeb says about a resource's status, a line each. */
const Messages = Nullable(Type.Array(Type.String()));

export const OrganizationResponse = Type.Object({
  organization: Nullable(Type.Object({ name: Text })),
});

export const AppsResponse = Type.Object({
  apps: Nullable(Type.Array(Type.Object({ id: Text, name: Text, organization_id: Text }))),
});

/** A service: the app it belongs to, its status, and the deployments it runs and rolls out. */
export const Service = Type.Object({
  id: Text,
  name: Text,
  type: Text,
  app_id: Text,
  status: Text,
  messages: Messages,
  active_deployment_id: Text,
  latest_deployment_id: Text,
});
export type Service = Static<typeof Service>;

export const ServicesResponse = Type.Object({ services: Nullable(Type.Array(Service)) });

export const ServiceResponse = Type.Object({ service: Service });

export const Deployment = Type.Object({ id: Text, status: Text, messages: Messages, created_at: Text });
export type Deployment = Static<typeof Deployment>;

export const DeploymentResponse = Type.Object({ deployment: Deployment });

export const Instance = Type.Object({
  id: Text,
  status: Text,
  region: Text,
  replica_index: Nullable(Type.Number()),
  messages: Messages,
  created_at: Text,
});
export type Instance = Static<typeof Instance>;

export const InstancesResponse = Type.Object({ instances: Nullable(Type.Array(Instance)) });

/** A log line: when it was written, its text, and the stream it was written to. */
export const LogEntry = Type.Object({
  created_at: Text,
  msg: Text,
  labels: Nullable(Type.Object({ stream: Text })),
});
export type LogEntry = Static<typeof LogEntry>;

export const LogsResponse = Type.Object({
  data: Nullable(Type.Array(LogEntry)),
  pagination: Nullable(Type.Object({ has_more: Nullable(Type.Boolean()) })),
});
export type LogsResponse = Static<typeof LogsResponse>;

/** An error body: the message is in `message`. */
export const ErrorBody = Type.Object({ message: Text });
export type ErrorBody = Static<typeof ErrorBody>;
