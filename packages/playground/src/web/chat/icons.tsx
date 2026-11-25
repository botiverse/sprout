/** The few icons the chat page draws itself (the playground does not depend on an icon package). */
import type { SVGProps } from "react";

const base = (props: SVGProps<SVGSVGElement>) => ({
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
  ...props,
});

export const HashIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" /></svg>
);
export const PlusIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M12 5v14M5 12h14" /></svg>
);
export const ChatIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>
);
export const TrashIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /></svg>
);
export const SendIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M12 19V5M5 12l7-7 7 7" /></svg>
);
export const StopIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" /></svg>
);
export const CopyIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></svg>
);
export const CheckIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="m5 12 5 5 9-10" /></svg>
);
export const ChevronIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="m9 6 6 6-6 6" /></svg>
);
export const ArrowDownIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M12 5v14M5 12l7 7 7-7" /></svg>
);
export const EditIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M12 20h9" /><path d="M16.5 3.500a2.100 2.100 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
);
export const CloseIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M18 6 6 18M6 6l12 12" /></svg>
);
export const ReplyIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 6 6v5" /></svg>
);
export const AlertIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></svg>
);
export const SproutIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg {...base(props)}><path d="M12 21v-9" /><path d="M12 12c0-4 3-7 8-7 0 4-3 7-8 7Z" /><path d="M12 15c0-3-2.500-5-7-5 0 3 2.500 5 7 5Z" /></svg>
);

/** The agent's avatar: a small pixel sprout (an inline picture; nothing is fetched). */
const PIXELS = ["....GG..", "...GGGG.", ".GG.GG..", "GGGG.G..", ".GG.G...", "....G...", "...BBB..", "..BBBBB."];
export const AGENT_AVATAR = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" shape-rendering="crispEdges"><rect width="10" height="10" fill="#e9f5dc"/>${PIXELS.map((row, y) => [...row].map((c, x) => (c === "." ? "" : `<rect x="${x + 1}" y="${y + 1}" width="1" height="1" fill="${c === "G" ? "#2f8f46" : "#8a5a2b"}"/>`)).join("")).join("")}</svg>`,
)}`;
