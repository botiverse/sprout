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
  Sprout,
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
  Sprout as SproutIcon,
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
