/**
 * The host side of reference mode: the validated nodes of the parts the guest sent with
 * `d`, for one surface. A later frame that holds { r: id } gets the same node object
 * back: it is not validated, not compared and not drawn again.
 * Ported from the prototype's registry.tsx (TreeRefs, MissingPartError).
 */
import type { VNode } from "@genui/protocol";

export interface PartStats {
  nodes: number;
  droppedProps: number;
  droppedEvents: number;
  unknownComponents: number;
}

export interface TreePart {
  /** What the node became: itself, a notice, or nothing. */
  nodes: VNode[];
  /** The id of every node the part holds, itself included (checked against each frame that refers to it). */
  ids: string[];
  /** Where it was validated: the same part elsewhere may validate differently. */
  inSvg: boolean;
  depth: number;
  stats: PartStats;
}

/** A frame refers to a part this host does not have (or has for another place): the host
 *  asks the guest for a full snapshot. */
export class MissingPartError extends Error {
  readonly code = "MISSING_REFERENCE";
}

export class TreeRefs {
  epoch = -1;
  readonly parts = new Map<number, TreePart>();
  /** The parts the frame being read defines, by their node (see repoint). */
  private defined = new Map<VNode, TreePart>();
  /**
   * The block scopes keyframes or has inline animations: validation renames those
   * across the whole tree, which a part validated on its own does not see. The caller
   * turns references off for the block.
   */
  unsafe = false;

  /** A frame starts. `epoch`: its `references.epoch`, or null for a full-tree frame
   *  (the table is left as it is). */
  begin(epoch: number | null): void {
    this.defined.clear();
    if (epoch === null || epoch === this.epoch) return;
    this.parts.clear();
    this.epoch = epoch;
  }
  define(id: number, part: TreePart): void {
    this.parts.set(id, part);
    if (part.nodes.length === 1) this.defined.set(part.nodes[0]!, part);
  }
  /** shareTree kept `kept` in place of the equal `fresh`: later references mean `kept`. */
  repoint(fresh: VNode, kept: VNode): void {
    const part = this.defined.get(fresh);
    if (part) part.nodes[0] = kept;
  }
}
