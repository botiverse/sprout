import type { ReactNode } from "react";
import {
  AntigravityLogo,
  ClaudeLogo,
  DeepSeekLogo,
  GeminiLogo,
  OpenAILogo,
} from "@pika-lab/icons";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Bug,
  ChartColumn,
  Check,
  ChevronRight,
  CircleCheck,
  CircleX,
  Code,
  Columns2,
  Copy,
  ExternalLink,
  Eye,
  Gauge,
  GitBranch,
  Maximize2,
  Menu,
  MessageSquare,
  Minimize2,
  Moon,
  Package,
  Palette,
  PanelLeft,
  PenTool,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Reply,
  ShieldAlert,
  Sigma,
  SlidersHorizontal,
  Square,
  Sun,
  Trash,
  TriangleExclamationPoint,
  Vote,
  Wifi,
  WifiOff,
  Wrench,
} from "lucide-react";

export {
  ArrowDown as ArrowDownIcon,
  ArrowUp as SendIcon,
  Bot as BotIcon,
  Bug as DebugIcon,
  ChartColumn as ChartIcon,
  Check as CheckIcon,
  ChevronRight as ChevronIcon,
  CircleCheck as CheckCircleIcon,
  CircleX as ErrorIcon,
  Code as InspectorIcon,
  Columns2 as SplitViewIcon,
  Copy as CopyIcon,
  ExternalLink as ExternalLinkIcon,
  Eye as EyeIcon,
  Gauge as GaugeIcon,
  GitBranch as DiagramIcon,
  Maximize2 as ExpandIcon,
  Menu as MenuIcon,
  MessageSquare as ChatIcon,
  Minimize2 as CollapseIcon,
  Moon as MoonIcon,
  Package as PackageIcon,
  Palette as PaletteIcon,
  PanelLeft as SidebarIcon,
  PenTool as CanvasIcon,
  Pencil as EditIcon,
  Play as PlayIcon,
  Plus as PlusIcon,
  RefreshCw as ResetIcon,
  Reply as ReplyIcon,
  ShieldAlert as ShieldAlertIcon,
  Sigma as MathIcon,
  SlidersHorizontal as SlidersIcon,
  Square as StopIcon,
  Sun as SunIcon,
  Trash as TrashIcon,
  TriangleExclamationPoint as WarningIcon,
  Vote as PollIcon,
  Wifi as WifiIcon,
  WifiOff as WifiOffIcon,
  Wrench as RepairIcon,
};

/**
 * Bespoke Sprout brand mark (V4 Embrace Leaf Bubble): two asymmetric geometric leaves
 * cradling together into a chat bubble silhouette — generative UI sprouting in dialogue.
 */
export function SproutIcon({
  size = 16,
  className,
}: {
  size?: number;
  className?: string;
}): ReactNode {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M3.4 12.4C3.4 7.0 7.6 3.2 14.2 3.2C17.2 3.2 19.5 3.8 20.8 4.6C20.3 9.7 16.9 13.2 11.2 13.2C8.6 13.2 6.5 14.1 5.0 15.7C3.9 14.8 3.4 13.7 3.4 12.4Z"
        fill="currentColor"
      />
      <path
        d="M20.6 8.4C20.9 9.5 21.0 10.6 21.0 11.9C21.0 16.6 17.4 19.6 11.8 19.6H7.6L4.0 21.1C3.52 21.3 3.06 20.86 3.26 20.38L4.6 17.25C6.1 15.7 8.4 14.9 11.5 14.9C16.2 14.9 19.4 12.5 20.6 8.4Z"
        fill="currentColor"
        opacity="0.72"
      />
    </svg>
  );
}

/**
 * Renders the brand icon from `@pika-lab/icons` matching a model/provider pair.
 */
export function ModelBrandIcon({
  provider,
  model,
  size = 14,
}: {
  provider?: string | null;
  model?: string | null;
  size?: number;
}): ReactNode {
  const m = (model ?? "").toLowerCase();
  const p = (provider ?? "").toLowerCase();
  if (m.includes("gemini")) {
    return <GeminiLogo variant="color" size={size} />;
  }
  if (
    m.includes("claude") ||
    m.includes("sonnet") ||
    m.includes("opus") ||
    m.includes("haiku") ||
    m.includes("fable") ||
    p.includes("claude") ||
    p.includes("anthropic")
  ) {
    return <ClaudeLogo variant="color" size={size} />;
  }
  if (m.includes("gpt") || m.includes("o1") || m.includes("o3") || p.includes("codex") || p.includes("openai")) {
    return <OpenAILogo variant="mono" size={size} />;
  }
  if (m.includes("deepseek") || p.includes("deepseek")) {
    return <DeepSeekLogo variant="color" size={size} />;
  }
  if (p.includes("antigravity")) {
    return <AntigravityLogo variant="color" size={size} />;
  }
  return <Bot size={size} />;
}
