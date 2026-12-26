import { CliRenderEvents, TextAttributes, TextBuffer, type CliRenderer, type OptimizedBuffer } from "@opentui/core";
import { registerRendererMeasure } from "../../ui-core/rendering/text-width.js";

function changedUnicode(before: Uint32Array, after: Uint32Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (before[i] !== after[i] && (before[i]! > 127 || after[i]! > 127)) return true;
  }
  return false;
}

function invalidateRow(current: OptimizedBuffer, next: OptimizedBuffer, row: number): void {
  const previousStyle = current.buffers.attributes;
  const nextStyle = next.buffers.attributes;
  const start = row * next.width;
  for (let i = start; i < start + next.width; i++) {
    if (previousStyle[i] === nextStyle[i]) previousStyle[i] = nextStyle[i]! ^ TextAttributes.BOLD;
  }
}

function trackRendererWidth(renderer: CliRenderer): void {
  let method = renderer.widthMethod;
  let buffer = TextBuffer.create(method);
  const measure = (text: string): number => {
    buffer.setText(text);
    return buffer.length;
  };
  let unregister = registerRendererMeasure(measure);
  const refresh = (): void => {
    if (method === renderer.widthMethod) return;
    method = renderer.widthMethod;
    unregister();
    buffer.destroy();
    buffer = TextBuffer.create(method);
    unregister = registerRendererMeasure(measure);
  };
  renderer.on(CliRenderEvents.CAPABILITIES, refresh);
  renderer.once(CliRenderEvents.DESTROY, () => {
    renderer.off(CliRenderEvents.CAPABILITIES, refresh);
    unregister();
    buffer.destroy();
  });
}

export function installComplexTextRepaint(
  renderer: CliRenderer,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const explicit = env.OPENTUI_FORCE_WCWIDTH || env.OPENTUI_FORCE_UNICODE || env.OPENTUI_FORCE_NOZWJ;
  if (!explicit && /^iterm(?:\.app|2)?$/i.test(env.TERM_PROGRAM ?? "")) {
    Object.defineProperty(renderer, "widthMethod", { configurable: true, value: "unicode-wide" });
  }
  trackRendererWidth(renderer);
  renderer.addPostProcessFn((next) => {
    const current = renderer.currentRenderBuffer;
    if (current.width !== next.width || current.height !== next.height) return;
    const before = current.buffers.char;
    const after = next.buffers.char;
    for (let row = 0; row < next.height; row++) {
      const start = row * next.width;
      if (changedUnicode(before, after, start, start + next.width)) invalidateRow(current, next, row);
    }
  });
}
