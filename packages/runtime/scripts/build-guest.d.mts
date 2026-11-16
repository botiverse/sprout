export interface GuestRuntimeManifest {
  guestRuntimeVersion: string;
  sha256: string;
  bytes: number;
  file: string;
}
export function guestRuntime(): Promise<{ source: string; manifest: GuestRuntimeManifest; info: string }>;
export function writeGuestRuntime(): Promise<GuestRuntimeManifest>;
