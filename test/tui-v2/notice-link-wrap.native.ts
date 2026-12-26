import assert from "node:assert/strict";
import { act, createElement } from "react";
import { RGBA } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { NoticeRow } from "../../src/tui-v2/components/transcript/notice-row.js";
import { themeFor } from "../../src/ui-core/rendering/theme.js";
import type { NoticeItem } from "../../src/ui-core/state/transcript-types.js";

const URL =
  "https://accounts.google.com/v3/signin/continue?plt=AKgnsbvV54SDH-lT3kJH7aaOIG_Dm85RztC7b5d_y30qO4CA_rQWMP9JrLzUZumhx-fWVFERkZdrxEEU1TeHHI1DVAKo8MXtOZmaUI4X043FNmWmXL9KzX4D34jE-wxPohMz2TFO7ppN&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
const PREFIX = "Antigravity account verification required. Verify your account: ";

const item: NoticeItem = {
  id: "notice-1",
  sequence: 1,
  turnId: undefined,
  timestamp: 0,
  kind: "notice",
  level: "error",
  text: `${PREFIX}${URL}`,
};

const theme = themeFor("dark");
const accent = RGBA.fromHex(theme.accent).toInts();
const body = RGBA.fromHex(theme.diffDel).toInts();
const setup = await testRender(
  createElement(NoticeRow, { item, theme, contentWidth: 80 }),
  { width: 80, height: 20, useThread: false },
);

try {
  await act(async () => {
    await setup.flush();
  });
  const frame = setup.captureCharFrame();
  const lines = setup.captureSpans().lines;
  const spans = lines.flatMap((line) => line.spans).filter((span) => span.text.trim().length > 0);
  const linkText = spans
    .filter((span) => span.fg.toInts().every((value, index) => value === accent[index]))
    .map((span) => span.text)
    .join("");
  assert.equal(linkText, URL, `link styling must continue across every wrapped line\n${frame}`);
  const prefix = spans.find((span) => span.text.includes(PREFIX.trim()));
  assert.ok(prefix, frame);
  assert.deepEqual(prefix.fg.toInts(), body, frame);
  const linkLines = lines.filter((line) =>
    line.spans.some((span) => span.text.trim() && span.fg.toInts().every((value, index) => value === accent[index])),
  );
  assert.ok(linkLines.length > 1, `expected the URL to wrap across multiple lines\n${frame}`);
  console.log("Native notice link wrap passed");
} finally {
  await act(async () => {
    setup.renderer.destroy();
  });
}
