import type {
  ActorIdentity,
  ComponentRegistryPolicy,
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
} from "@sprout-build/protocol";

export const TEST_COMPONENTS: ComponentRegistryPolicy = {
  Card: {},
  Stack: {},
  Row: {},
  Text: {},
  Badge: {},
  Button: {},
  Popover: {},
  TagList: {},
};

export const HARDENING_COMPONENTS: ComponentRegistryPolicy = {
  Card: {},
  Button: {},
  Popover: { $slots: ["trigger", "content"] },
  Map: {},
  ECharts: {},
  Canvas: {},
  HostSecretInput: {
    $forbidEvents: true,
    $forbidAuthorStyle: true,
    $forbidFormAncestor: true,
  },
};

export const AUTHOR_ACTOR: ActorIdentity = {
  actorId: "u_alice",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

export const MEMBER_ACTOR: ActorIdentity = {
  actorId: "u_bob",
  isAuthor: false,
  isChannelMember: true,
  isAgent: false,
};

export function findV2ByTag(
  nodes: readonly ProtocolVNode[],
  tag: string,
): ProtocolVElement | null {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.tag === tag) return n;
    if (n.slots) {
      for (const slotNodes of Object.values(n.slots)) {
        const hit = findV2ByTag(slotNodes, tag);
        if (hit) return hit;
      }
    }
    if (n.children) {
      const hit = findV2ByTag(n.children, tag);
      if (hit) return hit;
    }
  }
  return null;
}

export function collectV2ByTag(
  nodes: readonly ProtocolVNode[],
  tag: string,
  out: ProtocolVElement[] = [],
): ProtocolVElement[] {
  for (const n of nodes) {
    if (typeof n === "string") continue;
    if (n.tag === tag) out.push(n);
    if (n.slots) {
      for (const slotNodes of Object.values(n.slots)) collectV2ByTag(slotNodes, tag, out);
    }
    if (n.children) collectV2ByTag(n.children, tag, out);
  }
  return out;
}

export function textContent(node: ProtocolVNode): string {
  if (typeof node === "string") return node;
  return (node.children ?? []).map(textContent).join("");
}
