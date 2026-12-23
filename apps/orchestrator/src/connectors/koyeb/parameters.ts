import { Type, type Static } from "typebox";

// The parameters of the Koyeb tools: each one's single declaration, which the loaded manifest
// offers as the tool's input_schema.

/** The most log lines one `logs` call returns, and the lines it returns when the call names no limit. */
export const LOG_LINES_CAP = 500;
export const LOG_LINES_DEFAULT = 100;

/** `list_services`: the services of the organization, or the ones with a name. */
export const ServicesQuery = Type.Object(
  { name: Type.Optional(Type.String({ description: "Keep the services whose name matches." })) },
  { additionalProperties: false },
);
export type ServicesQuery = Static<typeof ServicesQuery>;

/** `service_status`: one service by its id. */
export const ServiceLookup = Type.Object(
  { service_id: Type.String({ description: "Id of the service, from list_services." }) },
  { additionalProperties: false },
);

/** `logs`: whose log lines to read, which of them, over which period, and how many. */
export const LogsQuery = Type.Object(
  {
    service_id: Type.Optional(Type.String({ description: "Read the logs of this service." })),
    deployment_id: Type.Optional(Type.String({ description: "Read the logs of this deployment." })),
    instance_id: Type.Optional(Type.String({ description: "Read the logs of this instance." })),
    type: Type.Optional(
      Type.Union([Type.Literal("runtime"), Type.Literal("build")], { description: "Default runtime." }),
    ),
    stream: Type.Optional(
      Type.Union([Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("koyeb")], {
        description: "Keep one stream. koyeb is Koyeb's own system events. Default: every stream.",
      }),
    ),
    text: Type.Optional(Type.String({ description: "Keep the lines that contain this text." })),
    start: Type.Optional(Type.String({ description: "ISO timestamp the period starts at. Default: 15 minutes ago." })),
    end: Type.Optional(Type.String({ description: "ISO timestamp the period ends at. Default: now." })),
    limit: Type.Optional(
      Type.Integer({ description: `Lines to return, the most recent. Default ${LOG_LINES_DEFAULT}, max ${LOG_LINES_CAP}.` }),
    ),
  },
  { additionalProperties: false },
);
export type LogsQuery = Static<typeof LogsQuery>;
