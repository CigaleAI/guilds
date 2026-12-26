/** Why a Notion write cannot be proposed or decided, and the status HTTP answers it with. */
export class NotionWriteError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "NotionWriteError";
    this.status = status;
  }
}
