/**
 * Event dispatch hook (pre-hydration lazy queueing, live runtime dispatch,
 * conflict draft tracking) and safe link-click interception for `<SproutView>`.
 */
import { useCallback } from "react";
import type { MouseEvent } from "react";
import { isSafeHttpUrl } from "@sprout-build/protocol/vnode";
import type { SharedOpRequest, StaticTreeSnapshot } from "@sprout-build/protocol";
import type { SproutRuntime, V2SurfaceFrame } from "@sprout-build/core";
import {
  MAX_PRE_ACTIVATION_QUEUE,
  PASSIVE_HOVER_EVENTS,
  VIEW_HOST_COPY,
} from "../constants.js";
import { normalizeScopePrefixesJson, unwrapStaticSnapshotRoot } from "./snapshotHelpers.js";
import type {
  PendingActivationEvent,
  ViewMutableRefs,
  ViewStateSetters,
} from "./types.js";
import type { OpSettlementApi } from "./useOpSettlement.js";
import {
  detectInputArgsKind,
  extractInputEventText,
  findEventKeyForHandler,
  isTextChangeEvent,
} from "./vnodeHelpers.js";

export interface UseEventDispatchParams {
  readonly effectiveReadOnly: boolean;
  readonly streaming: boolean;
  readonly effectiveStrictFailAfterStream: boolean;
  readonly canUseWarmCache: boolean;
  readonly initialSnapshot: StaticTreeSnapshot | null | undefined;
  readonly effectiveEvictedSnapshot: StaticTreeSnapshot | null;
  readonly hydrationFailed: boolean;
  readonly effectiveFrame: V2SurfaceFrame | null;
  readonly isPreHydrationWarmCache: boolean;
  readonly refs: ViewMutableRefs;
  readonly setters: ViewStateSetters;
  readonly settlement: OpSettlementApi;
}

export function useEventDispatch(params: UseEventDispatchParams): {
  readonly dispatchEvent: (
    handlerId: string,
    args: readonly unknown[],
    sourceNodeId: string,
    rawArgs?: readonly unknown[],
  ) => boolean | "queued";
  readonly handleLinkClick: (event: MouseEvent<HTMLDivElement>) => void;
} {
  const {
    effectiveReadOnly,
    streaming,
    effectiveStrictFailAfterStream,
    canUseWarmCache,
    initialSnapshot,
    effectiveEvictedSnapshot,
    hydrationFailed,
    effectiveFrame,
    isPreHydrationWarmCache,
    refs,
    setters,
    settlement,
  } = params;
  const { getLiveRuntime, applyFrameUpdate } = settlement;

  const dispatchEvent = useCallback(
    (
      handlerId: string,
      args: readonly unknown[],
      sourceNodeId: string,
      rawArgs?: readonly unknown[],
    ): boolean | "queued" => {
      if (effectiveReadOnly || streaming || effectiveStrictFailAfterStream) return false;

      setters.setRuleRejection(null);
      setters.setHostNotice(null);

      const rt = getLiveRuntime();
      if (!rt || refs.syncedRuntimeRef.current !== rt) {
        const seenRoot =
          effectiveFrame?.root ??
          (effectiveEvictedSnapshot
            ? unwrapStaticSnapshotRoot(effectiveEvictedSnapshot.root)
            : canUseWarmCache && initialSnapshot
              ? unwrapStaticSnapshotRoot(initialSnapshot.root)
              : null);
        const seenSeq =
          effectiveFrame?.stateSeq ??
          effectiveEvictedSnapshot?.stateSeq ??
          (canUseWarmCache && initialSnapshot ? initialSnapshot.stateSeq : null);
        if (seenRoot !== null && seenSeq !== null) {
          const eventKey = findEventKeyForHandler(seenRoot, sourceNodeId, handlerId);
          if (eventKey && PASSIVE_HOVER_EVENTS.has(eventKey)) {
            return false;
          }
          const textChange = isTextChangeEvent(args, eventKey);
          const entry: PendingActivationEvent = {
            handlerId,
            args,
            sourceNodeId,
            eventKey,
            isTextChange: textChange,
            seenRootJson: normalizeScopePrefixesJson(seenRoot),
            seenSeq,
          };
          const q = refs.pendingActivationQueueRef.current;
          if (textChange) {
            const prevIdx = q.findIndex(
              (item) =>
                item.isTextChange &&
                item.sourceNodeId === sourceNodeId &&
                item.eventKey === eventKey,
            );
            if (prevIdx !== -1 && prevIdx === q.length - 1) {
              q[prevIdx] = entry;
            } else if (q.length < MAX_PRE_ACTIVATION_QUEUE) {
              q.push(entry);
            }
          } else if (q.length < MAX_PRE_ACTIVATION_QUEUE) {
            q.push(entry);
          }
          setters.setActivatingNodeIds((prev) => {
            if (prev.has(sourceNodeId)) return prev;
            const next = new Set(prev);
            next.add(sourceNodeId);
            return next;
          });
          setters.setInteractionRequested(true);
          if (hydrationFailed) {
            setters.setHydrationFailed(false);
            setters.setHydrationAttempt((n) => n + 1);
          }
          return "queued";
        }
        return false;
      }

      refs.preDispatchRootRef.current = effectiveFrame?.root ?? refs.lastRenderedRootRef.current;
      refs.rejectedInDispatchRef.current = false;
      const eventKey = findEventKeyForHandler(
        refs.preDispatchRootRef.current,
        sourceNodeId,
        handlerId,
      );
      const argsKind = detectInputArgsKind(args);
      const textChange = isTextChangeEvent(args, eventKey);
      const emittedOps = new Map<string, SharedOpRequest>();
      const suppressedOpIds: string[] = [];
      refs.activeDispatchInputRef.current = {
        nodeId: sourceNodeId,
        text: extractInputEventText(args),
        handlerId,
        eventKey,
        argsKind,
        isTextChange: textChange,
      };
      refs.activeDispatchEmittedOpsRef.current = emittedOps;
      refs.activeDispatchSuppressedOpsRef.current = suppressedOpIds;
      let res: ReturnType<SproutRuntime["dispatch"]>;
      try {
        res = rt.dispatch(handlerId, args, {
          expectedRevision: effectiveFrame?.revision,
        });
      } finally {
        refs.activeDispatchInputRef.current = null;
        refs.activeDispatchEmittedOpsRef.current = null;
        refs.activeDispatchSuppressedOpsRef.current = null;
      }
      if ((res.stoppedPropagation || res.defaultPrevented) && rawArgs && rawArgs.length > 0) {
        for (const raw of rawArgs) {
          if (!raw || typeof raw !== "object") continue;
          const ev = raw as { stopPropagation?: () => void; preventDefault?: () => void };
          if (res.stoppedPropagation && typeof ev.stopPropagation === "function") {
            ev.stopPropagation();
          }
          if (res.defaultPrevented && typeof ev.preventDefault === "function") {
            ev.preventDefault();
          }
        }
      }
      let nextFrame = res.frame;
      for (const sid of suppressedOpIds) {
        const cancelled = rt.cancelPendingOp(sid);
        if (cancelled) nextFrame = cancelled;
      }
      if (nextFrame) applyFrameUpdate(rt, nextFrame);
      if (res.diagnostics.length > 0) {
        refs.runtimeBindingsRef.current.get(rt)?.onDiagnostics?.(res.diagnostics);
      }
      if (res.error) {
        setters.setHostNotice(VIEW_HOST_COPY.actionFailed(refs.cbRef.current.locale));
        return false;
      }
      if (res.replayed === false || res.staleFrame === true) {
        setters.setHostNotice(VIEW_HOST_COPY.cardJustUpdated(refs.cbRef.current.locale));
        return false;
      }
      if (textChange && refs.conflictNoticesRef.current.some((c) => c.anchorNodeId === sourceNodeId)) {
        let changed = false;
        const nextList = refs.conflictNoticesRef.current.map((c) => {
          if (c.anchorNodeId !== sourceNodeId) return c;
          const acceptedOp = emittedOps.get(c.state);
          const nextUnaccepted = acceptedOp === undefined;
          const nextOp = acceptedOp ?? c.originalOp;
          const nextEventKey = eventKey ?? c.draftEventKey;
          const nextArgsKind = argsKind ?? c.draftArgsKind;
          if (
            c.draftUnaccepted !== nextUnaccepted ||
            c.originalOp !== nextOp ||
            c.draftHandlerId !== handlerId ||
            c.draftEventKey !== nextEventKey ||
            c.draftArgsKind !== nextArgsKind
          ) {
            changed = true;
            return {
              ...c,
              draftUnaccepted: nextUnaccepted,
              originalOp: nextOp,
              draftHandlerId: handlerId,
              draftEventKey: nextEventKey,
              draftArgsKind: nextArgsKind,
            };
          }
          return c;
        });
        if (changed) {
          refs.conflictNoticesRef.current = nextList;
          setters.setConflictNotices(nextList);
        }
      }
      return !refs.rejectedInDispatchRef.current;
    },
    [
      effectiveReadOnly,
      streaming,
      effectiveStrictFailAfterStream,
      canUseWarmCache,
      initialSnapshot,
      effectiveEvictedSnapshot,
      hydrationFailed,
      effectiveFrame,
      refs,
      setters,
      getLiveRuntime,
      applyFrameUpdate,
    ],
  );

  const handleLinkClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.type === "auxclick" && event.button !== 1) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      if (href.startsWith("#")) {
        if (event.type === "auxclick") event.preventDefault();
        return;
      }
      event.preventDefault();
      if (!streaming && !effectiveReadOnly && !isPreHydrationWarmCache && isSafeHttpUrl(href)) {
        refs.cbRef.current.onOpenLink?.(href);
      }
    },
    [streaming, effectiveReadOnly, isPreHydrationWarmCache, refs],
  );

  return { dispatchEvent, handleLinkClick };
}
