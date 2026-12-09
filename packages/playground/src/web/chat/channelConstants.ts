import type { SharedSnapshot } from "@sprout/protocol";
import { CHAT_ROLE, DESIGN_SYSTEM_ID } from "../../shared/constants";
import { parseMessageSegments } from "../../shared/parseMessage";
import type { DesignSystemId } from "../hostRegistries";
import type { WireMessage, WireMessageTiming } from "./chatSync";

export const SUGGESTION_CARDS: readonly { title: string; subtitle: string; prompt: string }[] = [
  {
    title: "ECharts 交互式图表",
    subtitle: "宿主直通 Apache ECharts：多指标切换、暗色自适应与一键复制结论",
    prompt: "用图表库画一个各季度营收、成本与利润率对比交互图，支持切换产品线并可一键复制摘要",
  },
  {
    title: "Canvas 互动涂鸦画板",
    subtitle: "受控 HTML5 <Canvas>：拖拽绘制、画笔粗细颜色与尾迹粒子",
    prompt: "拿 canvas 随便画点，支持点击拖拽画画、调画笔粗细颜色和粒子尾迹模式",
  },
  {
    title: "Mermaid 架构图浏览器",
    subtitle: "宿主直通 <Mermaid>：流程图与时序图切换、明暗主题实时联动",
    prompt: "用 Mermaid 画一个微服务网关与异步任务队列架构图，支持切换架构流程图和调用时序图",
  },
  {
    title: "Multi-CDN 数据工具",
    subtitle: "动态 import dayjs + d3-scale/d3-shape 沙箱纯计算与 SVG 折线图",
    prompt: "用 dayjs 和 d3-scale、d3-shape 做一个交互式项目里程碑倒计时与燃尽曲线工具",
  },
  {
    title: "Team Lunch Poll",
    subtitle: "多人共享状态协议、实时票数条、关闸确认与自动唤醒汇总",
    prompt: "A lunch poll for the team",
  },
  {
    title: "斐波那契交互课堂",
    subtitle: "自由 HTML/CSS/SVG：滑块递推、黄金比例收敛与几何螺旋可视化",
    prompt: "给我生成一个交互式学习斐波那契数列的东西",
  },
];

export const DS_OPTIONS: readonly DesignSystemId[] = [
  DESIGN_SYSTEM_ID.PIKA,
  DESIGN_SYSTEM_ID.RAFT_UI,
  DESIGN_SYSTEM_ID.OPEN,
];
export const EMPTY_MESSAGES: readonly WireMessage[] = [];
export const EMPTY_CARD_SNAPSHOTS: Record<string, SharedSnapshot> = {};

export const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
export const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "medium" });
export const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "long" });

export function formatSeconds(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatTimingSummary(timing?: WireMessageTiming): string | null {
  if (!timing) return null;
  const parts: string[] = [];
  if (typeof timing.firstTokenMs === "number") parts.push(`TTFT ${formatSeconds(timing.firstTokenMs)}`);
  if (typeof timing.firstReasoningMs === "number") parts.push(`thought ${formatSeconds(timing.firstReasoningMs)}`);
  if (typeof timing.totalMs === "number") parts.push(`total ${formatSeconds(timing.totalMs)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function summarizeOutlineText(msg: WireMessage): string {
  if (msg.role === CHAT_ROLE.USER) {
    const clean = msg.content.replace(/\s+/g, " ").trim();
    const chars = [...clean];
    return chars.length > 26 ? `${chars.slice(0, 26).join("")}…` : clean || "Prompt";
  }
  const segs = parseMessageSegments(msg.content);
  const prose = segs
    .filter((s) => s.kind === "text")
    .map((s) => s.content)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const hasCard = segs.some((s) => s.kind === "sprout");
  if (prose) {
    const chars = [...prose];
    const head = chars.length > 24 ? `${chars.slice(0, 24).join("")}…` : prose;
    return hasCard ? `✦ ${head}` : head;
  }
  return hasCard ? "✦ Interactive UI card" : "Assistant reply";
}
