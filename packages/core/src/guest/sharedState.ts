/**
 * V2 declarative shared state inside QuickJS (`useShared(name)` and snapshot sync).
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import { MAX_SNAPSHOT_BYTES } from "@sprout-build/protocol";
import type {
  GuestCoreHelpers,
  GuestPrimordials,
  GuestState,
  HostBridge,
  V2SharedPayload,
} from "./types.js";

export interface GuestSharedStateModule {
  applySharedV2Payload: (json: string) => boolean;
  useShared: (name: string) => Record<string, any>;
}

export function createSharedStateModule(
  p: GuestPrimordials,
  state: GuestState,
  bridge: HostBridge,
  helpers: GuestCoreHelpers,
  denied: (what: string, detail?: string) => void,
): GuestSharedStateModule {
  let v2Kinds: Record<string, string> = p.createNullObj();
  let v2States: Record<string, any> = p.createNullObj();
  let v2Locked: Record<string, true> = p.createNullObj();
  let v2Pending: Record<string, true> = p.createNullObj();
  let v2Writable: Record<string, true> = p.createNullObj();
  let v2Advanceable: Record<string, Record<string, true>> = p.createNullObj();
  let v2LastErrors: Record<string, string> = p.createNullObj();
  let v2Conflicts: Record<string, any> = p.createNullObj();
  let v2RawJson = "";

  function applySharedV2Payload(json: string): boolean {
    if (json === v2RawJson) return false;
    const parsed = p.jsonParse(json) as V2SharedPayload;
    if (!parsed || typeof parsed !== "object") return false;
    v2RawJson = json;

    const nextKinds = p.createNullObj();
    if (parsed.kinds && typeof parsed.kinds === "object") {
      const ks = p.ownKeys(parsed.kinds);
      for (let i = 0; i < ks.length; i++) nextKinds[ks[i]!] = parsed.kinds[ks[i]!]!;
    }
    v2Kinds = nextKinds;

    const nextStates = p.createNullObj();
    if (parsed.snapshot && parsed.snapshot.states && typeof parsed.snapshot.states === "object") {
      const sks = p.ownKeys(parsed.snapshot.states);
      for (let i = 0; i < sks.length; i++) nextStates[sks[i]!] = parsed.snapshot.states[sks[i]!];
    }
    v2States = nextStates;

    const nextLocked = p.createNullObj();
    const lockedArr = parsed.snapshot && p.isArray(parsed.snapshot.lockedStates) ? parsed.snapshot.lockedStates : [];
    for (let i = 0; i < lockedArr.length; i++) nextLocked[lockedArr[i]!] = true;
    v2Locked = nextLocked;

    const nextPending = p.createNullObj();
    const pendArr = p.isArray(parsed.pendingStates) ? parsed.pendingStates : [];
    for (let i = 0; i < pendArr.length; i++) nextPending[pendArr[i]!] = true;
    v2Pending = nextPending;

    const nextWritable = p.createNullObj();
    const writArr = p.isArray(parsed.writableStates) ? parsed.writableStates : [];
    for (let i = 0; i < writArr.length; i++) nextWritable[writArr[i]!] = true;
    v2Writable = nextWritable;

    const nextAdv = p.createNullObj();
    if (parsed.advanceableTargets && typeof parsed.advanceableTargets === "object") {
      const aks = p.ownKeys(parsed.advanceableTargets);
      for (let i = 0; i < aks.length; i++) {
        const k = aks[i]!;
        const targetMap = p.createNullObj();
        const targets = parsed.advanceableTargets[k];
        if (p.isArray(targets)) {
          for (let j = 0; j < targets.length; j++) targetMap[targets[j]!] = true;
        }
        nextAdv[k] = targetMap;
      }
    }
    v2Advanceable = nextAdv;

    const nextErrors = p.createNullObj();
    if (parsed.lastErrors && typeof parsed.lastErrors === "object") {
      const eks = p.ownKeys(parsed.lastErrors);
      for (let i = 0; i < eks.length; i++) nextErrors[eks[i]!] = parsed.lastErrors[eks[i]!]!;
    }
    v2LastErrors = nextErrors;

    const nextConflicts = p.createNullObj();
    if (parsed.conflicts && typeof parsed.conflicts === "object") {
      const cks = p.ownKeys(parsed.conflicts);
      for (let i = 0; i < cks.length; i++) nextConflicts[cks[i]!] = parsed.conflicts[cks[i]!];
    }
    v2Conflicts = nextConflicts;

    return true;
  }

  function emitSharedOp(
    stateName: string,
    opObj: Record<string, any>,
    ifSeq?: number | null,
    debounceMs?: number,
  ): boolean {
    if (state.origin !== "event") {
      denied("useShared." + stateName + "." + p.StringC(opObj.type), stateName);
      return false;
    }
    if (typeof bridge.sharedOp !== "function") return false;
    const safeOp = p.createNullObj();
    const opKeys = p.ownKeys(opObj);
    for (let i = 0; i < opKeys.length; i++) {
      const k = opKeys[i]!;
      safeOp[k] = opObj[k];
    }
    const envelope = p.createNullObj();
    envelope.state = stateName;
    envelope.op = safeOp;
    if (state.activeSourceNodeId !== null) envelope.sourceNodeId = state.activeSourceNodeId;
    if (ifSeq !== undefined) envelope.ifSeq = ifSeq;
    if (typeof debounceMs === "number" && p.isFiniteNum(debounceMs) && debounceMs > 0) {
      envelope.debounceMs = debounceMs > 5000 ? 5000 : Math.floor(debounceMs);
    }
    const serialized = helpers.safeJsonStringify(envelope);
    if (typeof serialized !== "string") {
      throw new p.ErrorC('useShared("' + stateName + '"): operation arguments must be JSON-serializable');
    }
    if (serialized.length > MAX_SNAPSHOT_BYTES) {
      throw new p.ErrorC('useShared("' + stateName + '"): operation payload exceeds ' + MAX_SNAPSHOT_BYTES + " characters");
    }
    const updatedJson = bridge.sharedOp(serialized);
    if (typeof updatedJson === "string" && updatedJson.length > 0) {
      applySharedV2Payload(updatedJson);
      state.dirty = true;
    }
    return true;
  }

  function useShared(name: string): Record<string, any> {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    if (typeof name !== "string" || !p.hasOwn(v2Kinds, name)) {
      const declared = p.ownKeys(v2Kinds);
      const avail = declared.length > 0 ? " Declared: " + p.arrJoin(declared, ", ") + "." : "";
      throw new p.ErrorC(
        'Unknown shared state "' +
          p.StringC(name) +
          '".' +
          avail +
          ' Declare it in `export const shared = { ... }` at the top of the file.',
      );
    }
    const kind = v2Kinds[name]!;
    const st = p.hasOwn(v2States, name) ? v2States[name] : null;
    const locked = p.hasOwn(v2Locked, name);
    const pending = p.hasOwn(v2Pending, name);
    const canWrite = p.hasOwn(v2Writable, name) && !locked;
    const lastError = p.hasOwn(v2LastErrors, name) ? v2LastErrors[name] : null;
    const conflict = p.hasOwn(v2Conflicts, name) ? helpers.cloneSafe(v2Conflicts[name]) : null;
    const seq = st && typeof st.seq === "number" ? st.seq : 0;
    const redacted = Boolean(st && st.redacted === true);

    if (kind === "field") {
      return p.freeze({
        kind: "field",
        value: st ? helpers.cloneSafe(st.value) : null,
        seq,
        updatedBy: st ? st.updatedBy ?? null : null,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        set: (value: any, ifSeqOrOpts?: number | null | { ifSeq?: number | null; debounceMs?: number }) => {
          if (ifSeqOrOpts && typeof ifSeqOrOpts === "object") {
            const seqArg = p.hasOwn(ifSeqOrOpts, "ifSeq") ? ifSeqOrOpts.ifSeq : undefined;
            const debArg = p.hasOwn(ifSeqOrOpts, "debounceMs") ? ifSeqOrOpts.debounceMs : undefined;
            return emitSharedOp(name, { type: "set", value }, seqArg, debArg);
          }
          return emitSharedOp(name, { type: "set", value }, ifSeqOrOpts);
        },
      });
    }

    if (kind === "perUser") {
      const mine = st ? helpers.cloneSafe(st.mine ?? null) : null;
      const counts = st && st.counts ? p.freeze(helpers.cloneSafe(st.counts)) : undefined;
      const total = st && typeof st.total === "number" ? st.total : 0;
      const entries = st && p.isArray(st.entries) ? p.freeze(helpers.cloneSafe(st.entries)) : undefined;
      const valueObj: Record<string, any> = { mine, total };
      if (counts !== undefined) valueObj.counts = counts;
      if (entries !== undefined) valueObj.entries = entries;
      return p.freeze({
        kind: "perUser",
        value: p.freeze(valueObj),
        mine,
        counts,
        total,
        entries,
        seq,
        redacted: false,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        set: (value: any) => emitSharedOp(name, { type: "set", value }),
        clear: () => emitSharedOp(name, { type: "clear" }),
      });
    }

    if (kind === "set") {
      const items = st && p.isArray(st.items) ? p.freeze(helpers.cloneSafe(st.items)) : p.freeze([]);
      return p.freeze({
        kind: "set",
        value: items,
        items,
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        has: (v: any): boolean => {
          for (let i = 0; i < items.length; i++) {
            if (p.objectIs(items[i], v)) return true;
          }
          return false;
        },
        add: (value: any) => emitSharedOp(name, { type: "add", value }),
        remove: (value: any) => emitSharedOp(name, { type: "remove", value }),
      });
    }

    if (kind === "list") {
      const items = st && p.isArray(st.items) ? p.freeze(helpers.cloneSafe(st.items)) : p.freeze([]);
      return p.freeze({
        kind: "list",
        value: items,
        items,
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        append: (item: any, appendOpts?: { afterId?: string | null; beforeId?: string | null }) => {
          const op: Record<string, any> = { type: "append", item };
          if (appendOpts && typeof appendOpts === "object") {
            if (p.hasOwn(appendOpts, "afterId") && appendOpts.afterId !== undefined) op.afterId = appendOpts.afterId;
            if (p.hasOwn(appendOpts, "beforeId") && appendOpts.beforeId !== undefined) op.beforeId = appendOpts.beforeId;
          }
          return emitSharedOp(name, op);
        },
        update: (id: string, item: any, ifSeq?: number | null) => {
          let nextItem = item;
          if (item && typeof item === "object" && !p.isArray(item) && typeof id === "string") {
            let existingVal: any = null;
            for (let i = 0; i < items.length; i++) {
              const entry = items[i];
              if (entry && entry.id === id) {
                existingVal = entry.value;
                break;
              }
            }
            if (existingVal && typeof existingVal === "object" && !p.isArray(existingVal)) {
              const merged = p.createNullObj();
              const prevKeys = p.ownKeys(existingVal);
              for (let i = 0; i < prevKeys.length; i++) {
                const k = prevKeys[i]!;
                merged[k] = existingVal[k];
              }
              const patchKeys = p.ownKeys(item);
              for (let i = 0; i < patchKeys.length; i++) {
                const k = patchKeys[i]!;
                if (item[k] !== undefined) merged[k] = item[k];
              }
              nextItem = merged;
            }
          }
          return emitSharedOp(name, { type: "update", id, item: nextItem }, ifSeq);
        },
        remove: (id: string) => emitSharedOp(name, { type: "remove", id }),
        move: (id: string, moveOpts?: { afterId?: string | null; beforeId?: string | null }) => {
          const op: Record<string, any> = { type: "move", id };
          if (moveOpts && typeof moveOpts === "object") {
            if (p.hasOwn(moveOpts, "afterId") && moveOpts.afterId !== undefined) op.afterId = moveOpts.afterId;
            if (p.hasOwn(moveOpts, "beforeId") && moveOpts.beforeId !== undefined) op.beforeId = moveOpts.beforeId;
          }
          return emitSharedOp(name, op);
        },
      });
    }

    if (kind === "counter") {
      return p.freeze({
        kind: "counter",
        value: st && typeof st.value === "number" ? st.value : 0,
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        add: (delta: number) => emitSharedOp(name, { type: "add", delta }),
        increment: (delta?: number) => emitSharedOp(name, { type: "add", delta: typeof delta === "number" ? delta : 1 }),
      });
    }

    // stage
    const current = st && typeof st.current === "string" ? st.current : "";
    const advMap = p.hasOwn(v2Advanceable, name) ? v2Advanceable[name]! : p.createNullObj();
    return p.freeze({
      kind: "stage",
      value: current,
      current,
      seq,
      updatedBy: st ? st.updatedBy ?? null : null,
      redacted: false,
      pending,
      locked,
      canWrite,
      lastError,
      conflict,
      canAdvanceTo: (target: string): boolean => typeof target === "string" && p.hasOwn(advMap, target),
      advance: (to: string) => emitSharedOp(name, { type: "advance", to }),
    });
  }

  return {
    applySharedV2Payload,
    useShared,
  };
}
