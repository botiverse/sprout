/**
 * The few file steps a durable write is made of, each of which FAILS when it did not do
 * what it is for. Used by the everyday commit (app.ts, persist) and by the migration of a
 * legacy data file (dataFile.ts).
 *
 *   - `writeSync` may write FEWER bytes than it was given and say so in what it returns.
 *     That is not an error to node; it is one here until every byte is written
 *     (`writeAll`: again from where it stopped; a call that writes nothing is a failure).
 *   - a file that is to REPLACE another is read back first and compared, byte for byte
 *     (`verifyFile`): a truncated or altered temp file is never renamed over a good one.
 *   - a rename is durable only when the DIRECTORY is synced (`fsyncDirectory`). An error
 *     there is an error (EIO is a disk that did not keep the rename). Tolerated, as "this
 *     platform or filesystem has no such thing", and nothing else:
 *       - Windows (`win32`): a directory cannot be opened for this at all (EPERM / EISDIR /
 *         EACCES on open, EPERM on fsync); renames there are not made durable this way;
 *       - EINVAL or ENOTSUP from fsync itself, on any platform: what fsync(2) answers for
 *         an object that does not support synchronisation (some network and FUSE
 *         filesystems for directories).
 *     Not being able to OPEN the directory elsewhere (ENOENT, EACCES, EMFILE) is an error.
 *
 * Every function takes the file calls it uses (`DurableFs`), so that tests can make one of
 * them write short, fail, or lie.
 */
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";

export interface DurableFs {
  openSync(path: string, flags: string, mode?: number): number;
  /** Returns the number of bytes written, which may be fewer than `length`. */
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync(from: string, to: string): void;
  readFileSync(path: string): Buffer;
  rmSync(path: string, options: { force: boolean }): void;
}
export const nodeFs: DurableFs = { openSync, writeSync, fsyncSync, closeSync, renameSync, readFileSync, rmSync };

const codeOf = (error: unknown): string => (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "");
/** What may be said of a file error: its code (ENOSPC, EIO), or our own words. Never a path. */
export function fileErrorText(error: unknown): string {
  if (error instanceof DurableStepError) return error.message;
  return codeOf(error) || "error";
}
/** One of the checks of this file did not hold. Its message is ours (no path, no content). */
export class DurableStepError extends Error {
  override name = "DurableStepError";
}

/** Every byte, or an error. */
export function writeAll(fs: DurableFs, fd: number, bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.length; ) {
    const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0 || written > bytes.length - offset) throw new DurableStepError(`a write of ${bytes.length - offset} bytes reported ${String(written)} written`);
    offset += written;
  }
}

/** A new file with exactly these bytes, synced. "wx": it must not exist yet. A close that fails is a failure too. */
export function writeFileSynced(fs: DurableFs, path: string, bytes: Uint8Array, flags: "w" | "wx"): void {
  const fd = fs.openSync(path, flags, 0o600);
  let failed = true;
  try {
    writeAll(fs, fd, bytes);
    fs.fsyncSync(fd);
    failed = false;
  } finally {
    try {
      fs.closeSync(fd);
    } catch (error) {
      // An error of the write or the sync is the one to report, not the close after it.
      // oxlint-disable-next-line no-unsafe-finally -- Only throws when write and fsync succeeded (!failed).
      if (!failed) throw error;
    }
  }
}

/** Throws unless the file holds exactly these bytes. */
export function verifyFile(fs: DurableFs, path: string, bytes: Uint8Array, what: string): void {
  const found = fs.readFileSync(path);
  if (found.length !== bytes.length) throw new DurableStepError(`${what} is ${found.length} bytes, not the ${bytes.length} that were written`);
  if (!found.equals(bytes)) throw new DurableStepError(`${what} does not hold the bytes that were written`);
}

const NOT_SUPPORTED = new Set(["EINVAL", "ENOTSUP"]);
/**
 * Makes a rename (or a new file's name) in this directory durable. See the head of this file for what is tolerated.
 * Returns true only when the directory WAS synced; false when the platform does not support it (tolerated, not thrown):
 * the rename then happened but is not known to be on the disk, so a caller that promises durability (app.ts, the
 * confirmed record behind `committed`) must not count it as confirmed.
 */
export function fsyncDirectory(fs: DurableFs, directory: string, platform: NodeJS.Platform = process.platform): boolean {
  let fd: number;
  try {
    fd = fs.openSync(directory, "r");
  } catch (error) {
    if (platform === "win32") return false;
    throw error;
  }
  try {
    fs.fsyncSync(fd);
    return true;
  } catch (error) {
    if (platform === "win32" || NOT_SUPPORTED.has(codeOf(error))) return false;
    throw error;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // The sync is what counts; its own error (or success) stands.
    }
  }
}

/** Cleanup inside error handling: whatever it does or fails to do, it does not throw. */
export function removeQuietly(fs: DurableFs, path: string): void {
  try {
    fs.rmSync(path, { force: true });
  } catch {
    // The error that brought us here is the one to report.
  }
}
