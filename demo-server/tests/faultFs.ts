// TEST-ONLY. node's file calls with a say in each: a write that is short, fails or lies,
// a sync or a rename that fails, a read that returns something else, a removal that fails.
import { statSync } from "node:fs";
import { nodeFs } from "../src/durableFile";
import type { DurableFs } from "../src/durableFile";

export const fileError = (code: string): Error => Object.assign(new Error(`${code}: injected`), { code });

export interface Faults {
  /** Called for every write. `nth`: 1 for the first write to this path since it was opened. Return the bytes to REALLY write and the count to REPORT, or throw. Default: all of it. */
  write?: (path: string, nth: number, length: number) => { write: number; report?: number } | undefined;
  /** Throw to fail the sync of a file or (`directory` true) of a directory. */
  fsync?: (path: string, directory: boolean) => void;
  rename?: (from: string, to: string) => void;
  /** Return bytes to answer a read with, in place of the file's. */
  read?: (path: string) => Buffer | undefined;
  rm?: (path: string) => void;
}

/** `faults` is read at every call, so a test can change it while a server runs. */
export function faultFs(faults: Faults): DurableFs & { calls: string[] } {
  const open = new Map<number, { path: string; writes: number }>();
  const calls: string[] = [];
  const name = (path: string) => path.split("/").pop()!;
  return {
    calls,
    openSync(path, flags, mode) {
      const fd = nodeFs.openSync(path, flags, mode);
      open.set(fd, { path, writes: 0 });
      return fd;
    },
    writeSync(fd, buffer, offset, length) {
      const file = open.get(fd)!;
      const said = faults.write?.(file.path, ++file.writes, length);
      calls.push(`write ${name(file.path)}`);
      if (!said) return nodeFs.writeSync(fd, buffer, offset, length);
      const written = said.write > 0 ? nodeFs.writeSync(fd, buffer, offset, Math.min(said.write, length)) : 0;
      return said.report ?? written;
    },
    fsyncSync(fd) {
      const file = open.get(fd)!;
      const directory = statSync(file.path).isDirectory();
      calls.push(`fsync ${directory ? "directory" : name(file.path)}`);
      faults.fsync?.(file.path, directory);
      nodeFs.fsyncSync(fd);
    },
    closeSync(fd) {
      open.delete(fd);
      nodeFs.closeSync(fd);
    },
    renameSync(from, to) {
      calls.push(`rename ${name(from)} -> ${name(to)}`);
      faults.rename?.(from, to);
      nodeFs.renameSync(from, to);
    },
    readFileSync(path) {
      calls.push(`read ${name(path)}`);
      return faults.read?.(path) ?? nodeFs.readFileSync(path);
    },
    rmSync(path, options) {
      calls.push(`rm ${name(path)}`);
      faults.rm?.(path);
      nodeFs.rmSync(path, options);
    },
  };
}
