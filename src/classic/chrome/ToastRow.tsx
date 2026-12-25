import type { ReactNode } from "react";
import { BlockRows } from "../feed/Feed.js";

export function ToastRow({ rows }: { readonly rows: readonly string[] }): ReactNode {
  if (rows.length === 0) return null;
  return <BlockRows id="toast" lines={rows} />;
}
