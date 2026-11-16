export interface GuestRuntimeManifest {
  guestRuntimeVersion: string;
  sha256: string;
  bytes: number;
  file: string;
  abi: GuestAbi;
}
export interface GuestAbi {
  abiVersion: number;
  entryPoints: { name: string; params: string[]; required: boolean; extension: boolean }[];
  hostBindings: string[];
  requiredBindings: string[];
  hooks: string[];
  reactNamespace: string[];
  programGlobals: string[];
  compilerGlobals: string[];
  capabilities: Record<string, string>;
}
export const ABI_VERSION: number;
export const REQUIRED_BINDINGS: string[];
export const EXTENSION_ENTRIES: string[];
export function readAbi(source: string): GuestAbi;
export function guestRuntime(): Promise<{ source: string; manifest: GuestRuntimeManifest; info: string; doc: string }>;
export function writeGuestRuntime(): Promise<GuestRuntimeManifest>;
