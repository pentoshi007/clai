import { useEffect, useRef, useState } from "react";
import type { ArtifactPagerSource, PagerContextUsage } from "../../../ui-core/rendering/artifact-pager-source.js";
import { contextChipLabel, contextEditPrefix } from "../../../ui-core/rendering/context-limit.js";
import { renderColumns } from "../../../ui-core/rendering/text-width.js";

export interface PagerContextLimitState {
  readonly usage: PagerContextUsage | undefined;
  readonly chip: string;
  readonly width: number;
  readonly openRequest: number;
  readonly editing: boolean;
  open(): void;
  set(limit: number | undefined): void;
  editingStarted(): void;
  editingDone(): void;
}

export function usePagerContextLimit(source: ArtifactPagerSource | undefined, unicode: boolean): PagerContextLimitState {
  const control = source?.contextLimit;
  const [usage, setUsage] = useState(() => control?.usage());
  const [openRequest, setOpenRequest] = useState(0);
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(false);

  useEffect(() => {
    setUsage(control?.usage());
    if (!control || !source?.watch) return;
    return source.watch(() => setUsage(control.usage()));
  }, [source, control]);

  const chip = usage ? contextChipLabel(usage.tokens, usage.limit) : "";
  return {
    usage,
    chip,
    width: chip ? renderColumns(`${contextEditPrefix(unicode)}${chip}`) : 0,
    openRequest,
    editing,
    open: () => {
      if (usage && !editingRef.current) setOpenRequest((count) => count + 1);
    },
    set: (limit) => {
      control?.set(limit);
      setUsage(control?.usage());
    },
    editingStarted: () => {
      editingRef.current = true;
      setEditing(true);
    },
    editingDone: () => {
      editingRef.current = false;
      setEditing(false);
    },
  };
}
