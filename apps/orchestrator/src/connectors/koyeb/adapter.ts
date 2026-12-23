import type { Static, TObject } from "typebox";
import { KoyebError, listServices, logs, ping, serviceStatus, type KoyebOptions } from "./client.js";
import { LogsQuery, ServiceLookup, ServicesQuery } from "./parameters.js";
import { adapterTool, toolsAdapter } from "../tools.js";
import { requiredCredential, translated, type AdapterTool, type ConnectorContext, type Credentials } from "../types.js";

/** What a Koyeb call is made with: the login's token and the run's HTTP client. */
function koyebOptions(creds: Credentials, ctx: ConnectorContext, message: string): KoyebOptions {
  return { token: requiredCredential(creds, "token", message), client: ctx.http };
}

/** The Koyeb tool `name`: `work` on its decoded arguments, a `KoyebError` answered as a `ConnectorError`. */
function koyebTool<P extends TObject>(
  name: string,
  parameters: P,
  work: (input: Static<P>, options: KoyebOptions) => Promise<string>,
): AdapterTool {
  return adapterTool({
    name,
    parameters,
    run: (input, creds, ctx) => {
      const options = koyebOptions(creds, ctx, "Koyeb API token is missing");
      return translated(KoyebError, () => work(input, options));
    },
  });
}

const TOOLS = [
  koyebTool("list_services", ServicesQuery, listServices),
  koyebTool("service_status", ServiceLookup, (input, options) => serviceStatus(input.service_id, options)),
  koyebTool("logs", LogsQuery, logs),
];

export default toolsAdapter(TOOLS, {
  async validate(creds, ctx) {
    const options = koyebOptions(creds, ctx, "Koyeb API token is required");
    return translated(KoyebError, () => ping(options));
  },
});
