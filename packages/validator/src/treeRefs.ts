/**
 * The host side of reference mode: the validated nodes of the parts the guest sent with
 * `d`, for one surface. A later frame that holds { r: id } gets the same node object
 * back: it is not validated, not compared and not drawn again.
 * Ported from the prototype's registry.tsx (TreeRefs, MissingPartError), then made
 * atomic: a frame's definitions are staged while it is read and enter the table only when
 * the whole frame validated (`commit`). A frame that fails leaves the table as it was.
 *
 * The table is valid for one surface, one runtime epoch, one catalog and one profile:
 * whoever changes any of them makes a new TreeRefs.
 */
import type { VNode } from "@genui/protocol";

export interface PartStats {
  nodes: number;
  droppedProps: number;
  droppedEvents: number;
  unknownComponents: number;
}

export interface TreePart {
  /** Items the part stands for (nodes and texts), for the frame's item quota. */
  items: number;
  /** What the node became: itself, a notice, or nothing. */
  nodes: VNode[];
  /** The id of every node the part holds, itself included (checked against each frame that refers to it). */
  ids: string[];
  /** Where it was validated: the same part elsewhere may validate differently. */
  inSvg: boolean;
  depth: number;
  stats: PartStats;
}

/** A frame refers to a part this host does not have (or has for another place). Internal
 *  to the validator: validateFrame turns it into a result with `needsFullSnapshot`. */
export class MissingPartError extends Error {
  readonly code = "MISSING_REFERENCE";
}

export class TreeRefs {
  /** The reference epoch of the committed table; -1 before the first. */
  epoch = -1;
  /** `frameRevision` of the last reference frame that was committed; 0 before the first. */
  lastFrame = 0;
  private parts = new Map<number, TreePart>();
  /** What the frame being read defines. */
  private staged: { epoch: number; fresh: boolean; parts: Map<number, TreePart> } | null = null;
  /** The parts the frame committed last defined, by their node (see repoint). */
  private defined = new Map<VNode, TreePart>();
  /**
   * The block scopes keyframes or has inline animations: validation renames those
   * across the whole tree, which a part validated on its own does not see. The caller
   * turns references off for the block.
   */
  unsafe = false;

  /** Parts in the committed table. */
  get size(): number {
    return this.parts.size;
  }

  /**
   * A reference frame starts. False: its base is not the frame committed last (or it
   * opens a new epoch without being a full rebuild): the host needs a full snapshot.
   * Nothing is changed either way until `commit`.
   */
  begin(epoch: number, baseFrameRevision: number): boolean {
    const fresh = epoch !== this.epoch;
    this.staged = { epoch, fresh, parts: new Map() };
    return fresh ? baseFrameRevision === 0 : baseFrameRevision === this.lastFrame;
  }

  /** The part `id` as the frame being read sees it. */
  get(id: number): TreePart | undefined {
    const staged = this.staged;
    if (!staged) return this.parts.get(id);
    return staged.parts.get(id) ?? (staged.fresh ? undefined : this.parts.get(id));
  }

  /** False: the id is taken in this epoch (a part id is never written twice). */
  define(id: number, part: TreePart): boolean {
    if (!this.staged || this.get(id)) return false;
    this.staged.parts.set(id, part);
    return true;
  }

  /** The frame validated: its definitions are the table's now. */
  commit(frameRevision: number): void {
    const staged = this.staged;
    if (!staged) return;
    this.staged = null;
    if (staged.fresh) {
      this.parts = staged.parts;
      this.epoch = staged.epoch;
    } else for (const [id, part] of staged.parts) this.parts.set(id, part);
    this.lastFrame = frameRevision;
    this.defined.clear();
    for (const part of staged.parts.values()) if (part.nodes.length === 1) this.defined.set(part.nodes[0]!, part);
  }

  /** The frame failed: forget what it defined. */
  rollback(): void {
    this.staged = null;
  }

  /** The host lost its parts (a memory warning, say): the next reference misses and a full snapshot is asked for. */
  clear(): void {
    this.parts.clear();
    this.defined.clear();
  }

  /** shareTree kept `kept` in place of the equal `fresh`: later references mean `kept`. */
  repoint(fresh: VNode, kept: VNode): void {
    const part = this.defined.get(fresh);
    if (part) part.nodes[0] = kept;
  }
}
