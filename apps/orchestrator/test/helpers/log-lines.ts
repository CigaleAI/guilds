import { logWriter } from "../../src/observability/log.js";

/** The JSON log lines written while `run` runs, in order; the writer is restored after. */
export async function captureLogLines(run: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const chunks: string[] = [];
  const originalWrite = logWriter.write;
  logWriter.write = (chunk: string) => {
    chunks.push(chunk);
  };
  try {
    await run();
  } finally {
    logWriter.write = originalWrite;
  }
  return chunks
    .join("")
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line): Record<string, unknown> => JSON.parse(line));
}
