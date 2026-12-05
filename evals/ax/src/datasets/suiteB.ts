/**
 * Suite B: First-Shot Interactive Quality & Bidirectional Comms Benchmark (12 cases).
 * Strict anti-leak discipline: describes ONLY user-visible behavior; ZERO API/function/param names
 * (`draft`, `host.chat`, `useShared`, `export const shared`, `export const wake`).
 */
import type { SuiteBCase } from "../types";

const LAPTOP_LIST = `1. AirBook 13 — ¥6,999，1.24 kg，16GB，核显
2. ProSlim 14 — ¥9,499，1.55 kg，32GB，独显 RTX 4060
3. Feather X1 — ¥8,299，1.08 kg，16GB，核显
4. Creator 16 — ¥12,999，2.05 kg，32GB，独显 RTX 4070
5. LiteGo 14 — ¥4,899，1.38 kg，16GB，核显
6. WorkMate 15 — ¥7,699，1.72 kg，24GB，独显 RTX 4050`;

export const SUITE_B_CASES: readonly SuiteBCase[] = [
  // ---- 8 interactive UI tasks ----
  {
    id: "B-UI-01",
    host: "solo",
    comms: "none",
    prompt: "做一个 200 万房贷对比计算器，让我能拖动调整贷款年限（20–30 年）和年利率（2.8%–4.2%），实时对比等额本息与等额本金的月供和总利息差额。",
  },
  {
    id: "B-UI-02",
    host: "solo",
    comms: "none",
    prompt: `用下面 6 款笔记本数据做一个实时筛选对比工具，支持按预算上限滑块、重量上限和是否需要独显筛选并按价格排序：\n${LAPTOP_LIST}`,
  },
  {
    id: "B-UI-03",
    host: "solo",
    comms: "none",
    prompt: "做一个正则表达式实时测试器，预填 `^[\\w.-]+@[\\w.-]+\\.[a-z]{2,}$` 和 4 行邮箱样例，让我随时改正则或测试文本并实时标出匹配结果。",
  },
  {
    id: "B-UI-04",
    host: "solo",
    comms: "none",
    prompt: "做一个跨时区会议时间选择器：包含上海、伦敦、旧金山、东京 4 个城市，拖动参考小时滑块时实时显示各地时间并高亮大家都在 9:00–18:00 工作时间的重叠段。",
  },
  {
    id: "B-UI-05",
    host: "solo",
    comms: "none",
    prompt: "做一个配色对比度检查器：允许输入或调整前景色与背景色，实时计算 WCAG 对比度比值，给出示例预览以及 AA / AAA 是否通过的明确徽标。",
  },
  {
    id: "B-UI-06",
    host: "solo",
    comms: "none",
    prompt: "做一个接口重试退避策略可视化工具：支持调节初始延迟（ms）、退避倍数、最大重试次数和是否开启抖动，在时间轴上直观画出每次重试时间点和总最坏耗时。",
  },
  {
    id: "B-UI-07",
    host: "solo",
    comms: "none",
    prompt: "做一个 CSS Grid 交互演练场：能实时切换列数（2/3/4 列）、间距和对齐方式，右侧/下方立即展示格子排布变化与对应 CSS 片段。",
  },
  {
    id: "B-UI-08",
    host: "solo",
    comms: "none",
    prompt: "做一个 5 人聚餐 AA 分账计算器：能修改每个人点单金额、公共酒水费和服务费比例，实时算出人均分摊和谁该给谁转账多少。",
  },

  // ---- 4 bidirectional host-communication tasks (V2 declarative shared/wake/draft, zero API names) ----
  {
    id: "B-COM-01",
    host: "solo",
    comms: "draft_only",
    prompt: "给客服做一个常见退款理由快捷生成器：点选退款原因（物流延误/商品破损/尺寸不合）并输入退款金额后，点击「填入回复草稿」把一段礼貌的建议回复直接放到客服自己的聊天输入框里，方便客服改完语气再决定要不要发送（不要直接发出去）。",
  },
  {
    id: "B-COM-02",
    host: "group",
    comms: "shared_quiet",
    prompt: "做一个团队周四午餐投票（拉面、川菜、日料、披萨 4 个选项）：成员选好并点「提交投票」时，全员实时看到票数统计，但平时投票保持安静，不要每投一票都唤醒助手刷屏。",
  },
  {
    id: "B-COM-03",
    host: "group",
    comms: "shared_and_wake",
    prompt: "做一个 Bug 认领看板（含 3 条待认领 Bug：登录超时、导出 CSV 乱码、深色模式图标看不清）：成员点「认领」后界面上所有人都同步看到已认领状态，同时在每次认领发生时自动唤醒助手记录跟进。",
  },
  {
    id: "B-COM-04",
    host: "group",
    comms: "shared_stage_wake",
    prompt: "做一个发布审批确认面板（展示版本号 v2.4.0、检查摘要和审批阶段 open -> approved）：审批人点击「批准放行」把审批阶段推进到已批准并锁定修改，同时唤醒助手在频道中汇总发布结论。",
  },
];
