/**
 * A stable access token from a file (SPROUT_ACCESS_TOKEN_FILE), so that the page's URL
 * survives a restart of the server.
 *
 * The file is a secret: it must be a regular file (not a link), owned by this user, with
 * no permission for group or others (mode 0600 or stricter). Anything else stops the
 * start: a token other accounts can read is not a token. When the file does not exist it
 * is made (exclusively, mode 0600) with 32 random bytes as hex. The token is never part
 * of an error message, and the caller does not print it.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, writeSync } from "node:fs";

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;

export function accessTokenFromFile(path: string): { token: string; created: boolean } {
  let exists = true;
  try {
    lstatSync(path);
  } catch {
    exists = false;
  }
  if (!exists) {
    const token = randomBytes(32).toString("hex");
    // "wx": fails when something appeared at the path meanwhile (never follows a link into another file).
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, `${token}\n`);
    } finally {
      closeSync(fd);
    }
    return { token, created: true };
  }
  const link = lstatSync(path);
  if (!link.isFile()) throw new Error(`SPROUT_ACCESS_TOKEN_FILE (${path}) must be a regular file, not a link or a directory`);
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`SPROUT_ACCESS_TOKEN_FILE (${path}) must be a regular file`);
    if ((stat.mode & 0o077) !== 0) throw new Error(`SPROUT_ACCESS_TOKEN_FILE (${path}) has mode ${(stat.mode & 0o777).toString(8).padStart(4, "0")}: it must be 0600 (chmod 600), readable by its owner only`);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error(`SPROUT_ACCESS_TOKEN_FILE (${path}) is not owned by the user the server runs as`);
    const token = readFileSync(fd, "utf8").trim();
    // Said without the content: an error message goes to a log.
    if (!TOKEN.test(token)) throw new Error(`SPROUT_ACCESS_TOKEN_FILE (${path}) does not hold a token: 32 to 256 characters of A-Z a-z 0-9 _ - on one line`);
    return { token, created: false };
  } finally {
    closeSync(fd);
  }
}
