import { McpTransportError } from "../transport.js";

export type McpSignInNeed = "client" | "credentials";

export class McpSignInError extends McpTransportError {
  constructor(readonly need: McpSignInNeed, message: string) {
    super("protocol", message);
    this.name = "McpSignInError";
  }
}
