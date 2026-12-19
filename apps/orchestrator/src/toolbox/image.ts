import { Type } from "typebox";
import { sniffImage } from "../attachments/sniff.js";
import { agentDisplayPath, readAgentFile, writeAgentFile } from "../lib/agent-file.js";
import { ToolArgumentError, ToolUnavailableError } from "./errors.js";
import { homeFile, workspace } from "./file.js";
import { nativeTool, type ToolRun } from "./types.js";

/** The tool that makes an image with the agent's image model and lands it in the agent's home. */
export const IMAGE_TOOL = "image_generate";

/** Where `image_generate` lands an image when the agent names no destination: `images/<call id>` in its home, with the image's extension. */
export const IMAGE_FOLDER = "images";

/** The most images one call works from. */
const MAX_REFERENCES = 16;

/** The largest image a call works from, in bytes. */
const REFERENCE_MAX_BYTES = 10 * 1024 * 1024;

/** The file extension of each media type an image model answers with. */
const EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/svg+xml", "svg"],
]);

/** An image of the agent's home as the `data:` URL of its bytes; refused when it is not a JPEG, PNG, GIF, or WebP image. */
async function referenceUrl(run: ToolRun, homePath: string): Promise<string> {
  const read = await homeFile(readAgentFile(workspace(run), homePath, REFERENCE_MAX_BYTES));
  return `data:${sniffImage(read.bytes).mime};base64,${read.bytes.toString("base64")}`;
}

export const imageGenerate = nativeTool({
  name: IMAGE_TOOL,
  description:
    "Make an image from a prompt with your image model, or edit and combine images of your home by " +
    "naming them in references; an image attached to a message is in your home at the path its message " +
    "names. The image lands in your home at home_path, relative to your home or " +
    `absolute under it; omitted, it lands at ${IMAGE_FOLDER}/<call id> with the image's extension. The ` +
    "result is that path with the image's mime and bytes, not the image itself: you do not see it. To " +
    "change it, call again with its path in references. To hand it to others, share it with file_put and " +
    "link the display path it returns; nobody else opens a path in your home.",
  summary: "Make or edit an image with your image model; it lands in your home.",
  parameters: Type.Object({
    prompt: Type.String({ description: "what the image shows, or how to change the references" }),
    home_path: Type.Optional(
      Type.String({ description: `destination in your home; default ${IMAGE_FOLDER}/<call id> with the image's extension` }),
    ),
    references: Type.Optional(
      Type.Array(Type.String(), {
        maxItems: MAX_REFERENCES,
        description: "JPEG, PNG, GIF, or WebP images of your home to edit or work from, each relative to it or absolute under it",
      }),
    ),
  }),
  async handler(services, run, _hooks, call) {
    if (services.images === null) {
      throw new ToolUnavailableError("image generation is not available on this server");
    }
    const prompt = call.arguments.prompt.trim();
    if (!prompt) {
      throw new ToolArgumentError("prompt must be a non-empty string");
    }
    const workspaceDir = workspace(run);
    const references = await Promise.all((call.arguments.references ?? []).map((homePath) => referenceUrl(run, homePath)));
    const image = await services.images.generate(run, prompt, references);
    // The call is paid for from here on, so what it spent is kept whatever becomes of the file.
    call.metadata = { image_usage: image.usage };
    const stem = call.id.replace(/[^A-Za-z0-9_-]/g, "_");
    const destination =
      call.arguments.home_path?.trim() || `${IMAGE_FOLDER}/${stem}.${EXTENSIONS.get(image.mime) ?? "img"}`;
    const resolved = await homeFile(writeAgentFile(workspaceDir, destination, image.bytes));
    return JSON.stringify({
      home_path: agentDisplayPath(workspaceDir, resolved),
      mime: image.mime,
      bytes: image.bytes.length,
    });
  },
});
