/**
 * Internal shared types and mutable runtime state contract for the Sprout guest
 * runtime modules executed inside QuickJS.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */

export interface GuestGlobal {
  __log?: (level: string, message: string) => void;
  __now?: () => number;
  __enter?: (name: string) => number;
  __registerEntry?: (name: string, fn: (...args: any[]) => any) => void;
  __denied?: (what: string, origin: string, detail: string) => void;
  __chatDraft?: (text: string) => void;
  __openLink?: (url: string) => void;
  __hostInvoke?: (action: string, paramsJson: string) => number | string | void;
  __endEvent?: (stoppedPropagation?: number, defaultPrevented?: number) => void;
  __sharedOp?: (opJson: string) => string;
  __memoryLimit?: number;
  [key: string]: any;
}

export interface InstallGuestRuntimeOptions {
  /**
   * When true (set by `src/guest/entry.ts` inside QuickJS), installs native builtin
   * DoS/allocation guards, locks down `eval`/`Function`, and deep-freezes JS intrinsics.
   * Defaults to `false` so direct Node unit tests calling `installGuestRuntime(mockG)` do
   * not mutate the host Node realm's prototypes.
   */
  readonly lockdown?: boolean;
}

export interface VElementObj {
  $el: true;
  type: any;
  props: Record<string, any>;
  key: string | null;
  children: any[];
}

export interface HookSlot {
  kind: string;
  [key: string]: any;
}

export interface ComponentInstance {
  type: any;
  name: string;
  ver: number;
  hooks: HookSlot[];
  gen: number;
  unmounted: boolean;
  memoProps?: Record<string, any> | null;
  memoChildren?: any[] | null;
  memoResult?: any;
}

export interface TimerRecord {
  fn: (...args: any[]) => void;
  at: number;
  every: number;
  load: number;
  args: any[];
}

export interface RafRecord {
  fn: (ts: number) => void;
  load: number;
}

export interface V2HandlerEntry {
  fn: (...args: any[]) => any;
  nodeId: string;
  evName: string;
}

export interface V2SharedPayload {
  kinds: Record<string, string>;
  snapshot: {
    seq: number;
    lockedStates: string[];
    states: Record<string, any>;
  };
  pendingStates: string[];
  writableStates: string[];
  advanceableTargets: Record<string, string[]>;
  lastErrors: Record<string, string>;
  conflicts: Record<string, any>;
}

export interface ContextObj<T = any> {
  $ctx: true;
  _defaultValue: T;
  _stack: T[];
  Provider: { $ctxProvider: true; _ctx: ContextObj<T> };
  Consumer: { $ctxConsumer: true; _ctx: ContextObj<T> };
}

export interface GuestNote {
  code: string;
  message: string;
  nodeId?: string;
}

export type GuestOrigin = "none" | "module" | "render" | "effect" | "timer" | "event" | "ui_passive";

export interface GuestPrimordials {
  rApply: typeof Reflect.apply;
  rConstruct: typeof Reflect.construct;
  defineProp: typeof Object.defineProperty;
  getOwnDesc: typeof Object.getOwnPropertyDescriptor;
  getProtoOf: typeof Object.getPrototypeOf;
  freeze: typeof Object.freeze;
  objectIs: typeof Object.is;
  createObj: typeof Object.create;
  ownKeys: typeof Object.keys;
  hasOwn: (o: any, k: string) => boolean;
  createNullObj: () => Record<string, any>;
  jsonParse: typeof JSON.parse;
  jsonStringify: typeof JSON.stringify;
  isArray: typeof Array.isArray;
  arrPush: <T>(arr: T[], item: T) => void;
  arrPop: <T>(arr: T[]) => T | undefined;
  arrJoin: (arr: readonly string[], sep: string) => string;
  arrSlice: <T>(arr: readonly T[], start?: number, end?: number) => T[];
  StringC: StringConstructor;
  NumberC: NumberConstructor;
  isFiniteNum: typeof Number.isFinite;
  ErrorC: ErrorConstructor;
  RangeErrorC: RangeErrorConstructor;
  TypeErrorC: TypeErrorConstructor;
  FunctionC: FunctionConstructor;
  MapC: MapConstructor;
  PromiseC: PromiseConstructor;
  mapGet: <K, V>(m: Map<K, V>, k: K) => V | undefined;
  mapSet: <K, V>(m: Map<K, V>, k: K, v: V) => void;
  mapDelete: <K, V>(m: Map<K, V>, k: K) => void;
  mapClear: <K, V>(m: Map<K, V>) => void;
  mapForEach: <K, V>(m: Map<K, V>, fn: (v: V, k: K) => void) => void;
  mapSize: <K, V>(m: Map<K, V>) => number;
  mapFirstKey: <K, V>(m: Map<K, V>) => K | undefined;
  reTest: (re: RegExp, s: string) => boolean;
  strSlice: (s: string, a: number, b?: number) => string;
  strCode: (s: string, idx: number) => number;
  strLower: (s: string) => string;
  strStartsWith: (s: string, p: string) => boolean;
}

export interface HostBridge {
  log: (level: string, message: string) => void;
  now: () => number;
  enter: (name: string) => number;
  registerEntry?: (name: string, fn: (...args: any[]) => any) => void;
  denied?: (what: string, origin: string, detail: string) => void;
  chatDraft?: (text: string) => void;
  openLink?: (url: string) => void;
  /** Returns a positive invocation id when the host accepted the action, else a rejection reason. */
  invoke?: (action: string, paramsJson: string) => number | string | void;
  endEvent?: (stoppedPropagation?: number, defaultPrevented?: number) => void;
  sharedOp?: (opJson: string) => string;
  maxNativeArrayOpLen: number;
  maxNativeStringOpLen: number;
  chargeAlloc: (bytes: number) => void;
  resetAlloc: () => void;
}

export interface GuestCoreHelpers {
  safeJsonStringify: (val: any, depth?: number) => string;
  cloneSafe: (val: any) => any;
  cloneBoundedJsonValue: (val: any, depth: number, budget: { count: number }) => any;
  fnvHex: (input: string) => string;
  describeError: (err: any) => string;
}

export interface GuestState {
  origin: GuestOrigin;
  activeSourceNodeId: string | null;
  instances: Map<string, ComponentInstance>;
  prevHostTags: Map<string, string>;
  nextHostTags: Map<string, string>;
  registeredHostComponents: Record<string, any>;
  v2Handlers: Record<string, V2HandlerEntry>;
  v2Building: Record<string, V2HandlerEntry>;
  v2HandlerCount: number;
  usedV2NodeIds: Record<string, true>;
  root: any;
  rootName: string;
  goodRoot: any;
  cur: ComponentInstance | null;
  hookIdx: number;
  isRenderingComponent: boolean;
  renderPhaseUpdate: boolean;
  dirty: boolean;
  gen: number;
  pendingEffects: HookSlot[];
  nodeCount: number;
  codeVersion: number;
  frameSeq: number;
  idCounter: number;
  notes: GuestNote[];
  semanticValues: Record<string, any>;
  semanticCount: number;
  colorSchemeUsed: boolean;
  frameTextChars: number;
  textLimitNoted: boolean;
  handlerLimitNoted: boolean;
  chatContext: string | null;
  /** Deep-frozen host-provided JSON (`useHostData()` / `host.data`), `null` when unset. */
  hostData: any;
  /** Resolvers of `host.invoke()` promises awaiting a host result, keyed by invocation id. */
  pendingInvokes: Record<string, (result: any) => void>;
  pendingInvokeCount: number;
  motionReduced: boolean;
  colorScheme: "light" | "dark";
  loading: number;
}

export const GUEST_LIMITS = {
  MAX_NOTES: 16,
  MAX_HANDLERS: 2_048,
  MAX_RENDER_PASSES: 25,
  CHAT_TEXT_MAX: 4_000,
  MAX_SEMANTIC_VALUES: 16,
  MIN_DELAY: 4,
  MAX_DELAY: 2_147_483_647,
  MAX_TIMERS: 64,
  MAX_RAF: 32,
  MAX_PENDING_INVOKES: 64,
} as const;
