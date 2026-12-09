import type { ReactNode } from "react";
import {
  AntigravityLogo,
  ClaudeLogo,
  DeepSeekLogo,
  GeminiLogo,
  OpenAILogo,
} from "@pika-lab/icons";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Bug,
  Check,
  ChevronRight,
  Code2,
  Columns2,
  Copy,
  CornerDownRight,
  Eye,
  Gauge,
  Maximize2,
  Menu,
  MessageSquare,
  Minimize2,
  Moon,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Sprout,
  Square,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";

export {
  AlertCircle as AlertIcon,
  ArrowDown as ArrowDownIcon,
  ArrowUp as SendIcon,
  Bug as DebugIcon,
  Check as CheckIcon,
  ChevronRight as ChevronIcon,
  Code2 as InspectorIcon,
  Columns2 as SplitViewIcon,
  Copy as CopyIcon,
  CornerDownRight as ReplyIcon,
  Eye as EyeIcon,
  Gauge as GaugeIcon,
  Maximize2 as ExpandIcon,
  Menu as MenuIcon,
  MessageSquare as ChatIcon,
  Minimize2 as CollapseIcon,
  Moon as MoonIcon,
  Palette as PaletteIcon,
  PanelLeftClose as SidebarCloseIcon,
  PanelLeftOpen as SidebarOpenIcon,
  Pencil as EditIcon,
  Play as PlayIcon,
  Plus as PlusIcon,
  RotateCcw as ResetIcon,
  ShieldAlert as ShieldAlertIcon,
  Sparkles as SparklesIcon,
  Sprout as SproutIcon,
  Square as StopIcon,
  Sun as SunIcon,
  Trash2 as TrashIcon,
  Wifi as WifiIcon,
  WifiOff as WifiOffIcon,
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
  return <Sparkles size={size} />;
}
