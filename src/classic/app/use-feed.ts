import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getCurrentVersion } from "../../commands/update.js";
import { safeCwd } from "../../os/cwd.js";
import { getConfig, getProviderModel } from "../../store/config.js";
import { displayWorkdir } from "../../ui-core/rendering/intro-header.js";
import { DEFAULT_PERMISSION_MODE } from "../../safety/permission-mode.js";
import type { AppServices } from "../../ui-core/bootstrap/composition-root.js";
import type { TranscriptState } from "../../ui-core/state/transcript-types.js";
import type { IntroBlockInput } from "../blocks/intro-lines.js";
import type { BlockContext } from "../blocks/block-context.js";
import { blockContextFor, buildFeedBlocks, FeedBlockCache, type FeedBlock } from "../feed/feed-blocks.js";
import type { TranscriptWindow } from "../feed/transcript-window.js";
import { TranscriptViewport } from "../feed/transcript-viewport.js";
import { createInkTheme, type InkTheme } from "../render/ink-theme.js";
import { effectiveThinkingEffort } from "../../llm/capabilities.js";
import { TranscriptResources } from "../feed/transcript-resources.js";
import { BackgroundLayout } from "../feed/background-layout.js";
import { useSessionField } from "../../ui-core/react/use-transcript-meta.js";

export interface FeedSnapshot {
  readonly ink: InkTheme;
  readonly context: BlockContext;
  readonly blocks: readonly FeedBlock[];
  readonly window: TranscriptWindow;
  readonly columns: number;
  readonly generation: number;
  readonly navigationVersion: number;
  readonly requestedOffset: number;
}

export function introInputFor(services: AppServices): IntroBlockInput {
  const session = services.session.getState();
  const cfg = getConfig();
  const provider = session.provider ?? cfg.defaultProvider;
  const model = session.model ?? getProviderModel(provider);
  return {
    version: getCurrentVersion(),
    mode: session.mode,
    provider,
    model,
    permissions: cfg.permissions ?? DEFAULT_PERMISSION_MODE,
    workdir: displayWorkdir(safeCwd()),
    variant: effectiveThinkingEffort(provider, model, session.thinking) ?? "off",
    ultra: session.thinking.enabled && session.thinking.ultra === true,
    identity: session.identity,
  };
}

export function useInkTheme(services: AppServices): InkTheme {
  const { colorMode, unicode, themeHint } = services.capabilities;
  const identity = useSessionField(services.session, (state) => state.identity);
  return useMemo(
    () => createInkTheme({ themeHint, colorMode, unicode, identity }),
    [themeHint, colorMode, unicode, identity],
  );
}

export interface FeedLedgerState {
  generation: number;
  committedCount: number;
  consumedBoundaryToken: number;
}

export interface UseFeedInput {
  readonly services: AppServices;
  readonly state: TranscriptState;
  readonly columns: number;
  readonly liveBudgetRows: number;
  readonly now: number;
  readonly generation: number;
  readonly liveOffset: number;
  readonly navigationVersion: number;
  readonly intro: IntroBlockInput | undefined;
}

function sameBlocks(left: readonly FeedBlock[], right: readonly FeedBlock[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function useStableBlocks(blocks: readonly FeedBlock[]): readonly FeedBlock[] {
  const previous = useRef(blocks);
  if (previous.current !== blocks && !sameBlocks(previous.current, blocks)) previous.current = blocks;
  return previous.current;
}

export function useFeed(input: UseFeedInput): FeedSnapshot {
  const state = input.state;
  const ink = useInkTheme(input.services);
  const cache = useRef<FeedBlockCache | undefined>(undefined);
  const cacheIdentity = useRef(ink.theme);
  cache.current ??= new FeedBlockCache();
  if (cacheIdentity.current !== ink.theme) {
    cache.current.clear();
    cacheIdentity.current = ink.theme;
  }
  const viewport = useRef<TranscriptViewport | undefined>(undefined);
  viewport.current ??= new TranscriptViewport();
  const background = useRef<BackgroundLayout | undefined>(undefined);
  background.current ??= new BackgroundLayout();
  const [layoutVersion, setLayoutVersion] = useState(0);
  useEffect(() => () => background.current?.dispose(), []);
  const spool = input.services.session.spool;
  const resources = useMemo(() => new TranscriptResources(spool), [spool]);
  const resourceVersion = useSyncExternalStore(resources.subscribe, resources.snapshot);
  useEffect(() => () => resources.dispose(), [resources]);

  const view = useMemo(
    () => ({
      columns: input.columns,
      ink,
      now: input.now,
      spool: resources,
      generation: input.generation,
      intro: input.intro,
      deferLayout: true,
    }),
    [input.columns, input.generation, input.intro, input.now, resources, resourceVersion, ink],
  );
  const context = useMemo(() => blockContextFor(state, view), [state, view]);
  const blocks = useStableBlocks(useMemo(() => buildFeedBlocks(state, view, cache.current), [state, view]));
  useEffect(() => background.current!.schedule(blocks, () => setLayoutVersion((version) => version + 1)), [blocks]);
  const window = useMemo(
    () => viewport.current!.plan(blocks, input.liveBudgetRows, {
      columns: input.columns,
      generation: input.generation,
      navigationVersion: input.navigationVersion,
      offset: input.liveOffset,
    }),
    [blocks, layoutVersion, input.liveBudgetRows, input.liveOffset, input.columns, input.generation, input.navigationVersion],
  );
  useEffect(() => { void resources.prepare(state, window.visibleItemIds); }, [resources, state, window.visibleItemIds]);

  return {
    ink, context, blocks, window,
    columns: input.columns,
    generation: input.generation,
    navigationVersion: input.navigationVersion,
    requestedOffset: input.liveOffset,
  };
}
