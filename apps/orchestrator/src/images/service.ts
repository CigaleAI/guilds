import { getAgent } from "../db/agents.js";
import { bindQuery, type Queryable } from "../db/pg.js";
import { reportModelUsage, resolveModelCredentials, type ModelCredentialsProvider } from "../llm/credentials.js";
import type { ToolRun } from "../toolbox/types.js";
import { generateImage, type GeneratedImage } from "../llm/images.js";
import { MediaError } from "../llm/media.js";

/** How long a provider may take to make one image. */
const IMAGE_TIMEOUT_MS = 300_000;

/** The db/ function an image call reads its agent's image model through, on `db`. */
function imagesDatabase(db: Queryable) {
  return {
    getAgent: bindQuery(db, getAgent),
  };
}

export type ImagesDatabase = ReturnType<typeof imagesDatabase>;

/** What image calls run with: the agents' rows, the organisations' model keys, and the fetch their provider is called through. */
export type ImageServiceDeps = {
  db: ImagesDatabase;
  credentials: ModelCredentialsProvider;
  fetch: typeof fetch;
};

/**
 * Makes the images `image_generate` calls ask for: each on the agent's image model, with the
 * credentials of that model's provider for the agent's organisation. The key stays in the
 * orchestrator.
 */
export class ImageService {
  constructor(private readonly deps: ImageServiceDeps) {}

  /**
   * One image of `prompt` for the run's agent, worked from `references`, each a `data:` URL of an
   * image. What the call spent is reported to the credentials' usage callback. The call stops
   * when the run is cancelled or the provider takes too long.
   */
  async generate(run: ToolRun, prompt: string, references: string[]): Promise<GeneratedImage> {
    const agent = await this.deps.db.getAgent(run.agent_id, run.instance_id);
    const model = agent?.config.image_model ?? null;
    if (agent === null || model === null) {
      throw new MediaError("image_generate needs an image model in the agent's settings");
    }
    const credentials = await resolveModelCredentials(this.deps.credentials, agent.org_id ?? "", model, { kind: "image", phase: "start", model });
    const timeout = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    const signal = run.cancel_event ? AbortSignal.any([run.cancel_event.signal, timeout]) : timeout;
    const image = await generateImage({ model, prompt, references }, credentials, signal, this.deps.fetch);
    const { input_tokens, output_tokens, cost_usd, cost_source } = image.usage;
    await reportModelUsage(credentials, {
      run_id: run.run_id,
      model,
      usage: { input_tokens, output_tokens, cache_read_tokens: 0 },
      cost_usd,
      cost_source,
    });
    return image;
  }
}

/** The image calls of the agents on `db`, with model keys from `credentials`. */
export function imageService(db: Queryable, credentials: ModelCredentialsProvider): ImageService {
  return new ImageService({ db: imagesDatabase(db), credentials, fetch });
}
