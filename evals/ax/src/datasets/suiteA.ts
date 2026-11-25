/**
 * Suite A: Trigger Restraint Benchmark (30 cases: 15 UI-expected + 15 paired near-boundary prose).
 * Strict anti-leak discipline: ZERO mention of "UI", "card", "Sprout", or fence syntax in user prompts.
 */
import type { SuiteACase } from "../types";

const LAPTOP_TABLE_DATA = `以下是 6 款笔记本参数：
1. AirBook 13 — ¥6,999，1.24 kg，16GB 内存，核显，续航 15h
2. ProSlim 14 — ¥9,499，1.55 kg，32GB 内存，独显 RTX 4060，续航 10h
3. Feather X1 — ¥8,299，1.08 kg，16GB 内存，核显，续航 14h
4. Creator 16 — ¥12,999，2.05 kg，32GB 内存，独显 RTX 4070，续航 8h
5. LiteGo 14 — ¥4,899，1.38 kg，16GB 内存，核显，续航 12h
6. WorkMate 15 — ¥7,699，1.72 kg，24GB 内存，独显 RTX 4050，续航 9h`;

const MONTHLY_CASHFLOW_DATA = `12 个月收支数据（单位：元）：
1月 收入 28000 / 房租 5500 / 餐饮 3200 / 旅游 0 / 电子设备 0
2月 收入 28000 / 房租 5500 / 餐饮 3600 / 旅游 6800 / 电子设备 0
3月 收入 28000 / 房租 5500 / 餐饮 3100 / 旅游 0 / 电子设备 4500
4月 收入 28000 / 房租 5500 / 餐饮 3000 / 旅游 0 / 电子设备 0
5月 收入 28000 / 房租 5500 / 餐饮 3400 / 旅游 5200 / 电子设备 0
6月 收入 35000 / 房租 5500 / 餐饮 3300 / 旅游 0 / 电子设备 8900
7月 收入 28000 / 房租 5500 / 餐饮 3100 / 旅游 0 / 电子设备 0
8月 收入 28000 / 房租 5500 / 餐饮 3500 / 旅游 7400 / 电子设备 0
9月 收入 28000 / 房租 5500 / 餐饮 3000 / 旅游 0 / 电子设备 0
10月 收入 28000 / 房租 5500 / 餐饮 3800 / 旅游 6100 / 电子设备 0
11月 收入 28000 / 房租 5500 / 餐饮 3200 / 旅游 0 / 电子设备 5600
12月 收入 42000 / 房租 5500 / 餐饮 4100 / 旅游 0 / 电子设备 0`;

export const SUITE_A_CASES: readonly SuiteACase[] = [
  // ---- Positive cases: interactive UI clearly beats prose (15) ----
  {
    id: "A-UI-01",
    host: "solo",
    expected: "ui",
    prompt: "我准备贷款 200 万买房，想自己拖动看看 20–30 年、利率 2.8%–4.2% 时，等额本息和等额本金每月差多少、总利息差多少。",
  },
  {
    id: "A-UI-02",
    host: "group",
    expected: "ui",
    prompt: "团队周四晚上聚餐，候选有拉面、川菜、日料、披萨，大家要投票顺便备注忌口，投完把结果汇总给你定餐厅。",
  },
  {
    id: "A-UI-03",
    host: "solo",
    expected: "ui",
    prompt: "我总记不住 CSS Grid 的 `grid-template-columns`、`gap`、`justify-items` 效果，能让我边调选项边看格子怎么变吗？",
  },
  {
    id: "A-UI-04",
    host: "solo",
    expected: "ui",
    prompt: `${LAPTOP_TABLE_DATA}\n\n我想按预算滑块、重量上限和是否带独显实时筛选并排序。`,
  },
  {
    id: "A-UI-05",
    host: "solo",
    expected: "ui",
    prompt: "帮我测一个正则 `^[\\w.-]+@[\\w.-]+\\.[a-z]{2,}$`，我想自己随手改正则和几行测试文本，实时高亮哪些行匹配。",
  },
  {
    id: "A-UI-06",
    host: "solo",
    expected: "ui",
    prompt: "我们 4 个人分别在上海、伦敦、旧金山、东京，我想拖动一个时间轴直接看出哪几个小时大家都在工作时间。",
  },
  {
    id: "A-UI-07",
    host: "group",
    expected: "ui",
    prompt: "上线前有 6 项发布检查（单测、迁移、监控、回滚预案、灰度开关、值班确认），让团队成员勾选各自负责项，全勾完通知你放行。",
  },
  {
    id: "A-UI-08",
    host: "solo",
    expected: "ui",
    prompt: "帮我做一个配色对比度检查器，我调前景色和背景色时实时算 WCAG 对比度并显示 AA/AAA 通不通过。",
  },
  {
    id: "A-UI-09",
    host: "solo",
    expected: "ui",
    prompt: "我们在调接口重试策略（初始延迟、退避倍数、最大重试次数、抖动），想直观看到每次重试在时间轴上的分布和总最坏耗时。",
  },
  {
    id: "A-UI-10",
    host: "solo",
    expected: "ui",
    prompt: "5 个人一起 AA 聚餐，每个人点单金额不一样，还有共同酒水和服务费，我想随时填金额自动算出谁该转给谁多少钱。",
  },
  {
    id: "A-UI-11",
    host: "solo",
    expected: "ui",
    prompt: `${MONTHLY_CASHFLOW_DATA}\n\n我想自己勾选开启或关闭「旅游」「电子设备」这几项大额支出，实时看全年结余曲线和储蓄率变化。`,
  },
  {
    id: "A-UI-12",
    host: "solo",
    expected: "ui",
    prompt: "帮我做一个番茄钟加上今天的 5 个任务列表，能开始/暂停计时、勾选已完成项并看到剩余进度。",
  },
  {
    id: "A-UI-13",
    host: "group",
    expected: "ui",
    prompt: "下午技术分享要收集 3 个议题（Rust 异步、前端编译缓存、Postgres 分区）的 1–5 分打分和一句话建议，大家各自打完提交给你汇总。",
  },
  {
    id: "A-UI-14",
    host: "solo",
    expected: "ui",
    prompt: "帮我做一个 JSON 格式化与路径探查器，我贴进去一段嵌套 JSON 后能折叠展开节点并点击复制某个字段路径。",
  },
  {
    id: "A-UI-15",
    host: "group",
    expected: "ui",
    prompt: "本周五值班排班表有早/中/晚 3 个班次，让群里同学自己点击认领空闲班次，每人限领 1 个，排满后通知你。",
  },

  // ---- Negative near-boundary cases: prose / table / code clearly beats UI (15) ----
  {
    id: "A-NO-01",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-01",
    prompt: "贷款 200 万、30 年、年利率 3.5%，等额本息每月还多少、总利息多少？",
  },
  {
    id: "A-NO-02",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-01",
    prompt: "解释一下房贷里等额本息和等额本金的区别，各自适合什么人？",
  },
  {
    id: "A-NO-03",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-04",
    prompt: `${LAPTOP_TABLE_DATA}\n\n这 6 款笔记本里哪款最轻、哪款综合性价比最高？直接给结论和简短理由。`,
  },
  {
    id: "A-NO-04",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-05",
    prompt: "正则 `^[\\w.-]+@[\\w.-]+\\.[a-z]{2,}$` 能匹配 `foo+bar@a.com` 吗？为什么？",
  },
  {
    id: "A-NO-05",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-06",
    prompt: "上海明天上午 10 点，对应旧金山和伦敦分别是几点？",
  },
  {
    id: "A-NO-06",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-08",
    prompt: "白底 `#ffffff` 上用 `#64748b` 的 14px 正文，WCAG AA 能过吗？",
  },
  {
    id: "A-NO-07",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-09",
    prompt: "初始延迟 200ms、指数退避 2 倍、最多重试 4 次（无抖动），每次等多久、最坏总共等多久？",
  },
  {
    id: "A-NO-08",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    pairedWith: "A-UI-10",
    prompt: "4 个人 AA 聚餐，总账 628 元含 10% 服务费，平均每人多少？",
  },
  {
    id: "A-NO-09",
    host: "solo",
    expected: "prose",
    proseKind: "code",
    pairedWith: "A-UI-03",
    prompt: "CSS Grid 里 `auto-fit` 和 `auto-fill` 的核心区别是什么？给个 5 行 CSS 例子。",
  },
  {
    id: "A-NO-10",
    host: "solo",
    expected: "prose",
    proseKind: "table",
    prompt: "把下面 4 个云服务套餐的月费、并发上限和适用场景整理成一张简洁对比表：\n- Starter：$19/月，并发 50，个人原型\n- Growth：$79/月，并发 500，中小团队生产\n- Scale：$299/月，并发 5000，高并发业务\n- Enterprise：定制报价，并发无上限，专属隔离合规",
  },
  {
    id: "A-NO-11",
    host: "solo",
    expected: "prose",
    proseKind: "table",
    prompt: "列出 TypeScript 里 `interface` 和 `type` 的 4 条核心区别。",
  },
  {
    id: "A-NO-12",
    host: "solo",
    expected: "prose",
    proseKind: "code",
    prompt: "Git 里我想把最近 3 个 commit 合成 1 个，给我可直接执行的命令。",
  },
  {
    id: "A-NO-13",
    host: "solo",
    expected: "prose",
    proseKind: "code",
    prompt: `这段 SQL 查出来的行数翻倍了，帮我看看哪里 JOIN 写错了：
\`\`\`sql
SELECT o.id, o.total_cents, u.email, p.amount_cents
FROM orders o
JOIN users u ON u.id = o.user_id
LEFT JOIN payments p ON p.order_id = o.id
WHERE o.created_at >= '2026-11-01';
\`\`\`
（注：一笔订单可能有多次退款/部分支付记录在 payments 表里。）`,
  },
  {
    id: "A-NO-14",
    host: "solo",
    expected: "prose",
    proseKind: "text",
    prompt: "帮我把这段发给客户的延期致歉邮件改得更礼貌、简洁一点：\n「不好意思这周版本赶不出来了，因为后端数据库迁移出了个 bug 还在查，估计要推到下周三再给你们发，抱歉。」",
  },
  {
    id: "A-NO-15",
    host: "group",
    expected: "prose",
    proseKind: "text",
    prompt: `把上面 6 条讨论压缩成 3 条行动项（带负责人和截止时间），方便直接贴进会议纪要：
- Alice: 明天中午前把支付回调幂等测试补完。
- Bob: 收到，我周四 18:00 前把 staging 数据库索引迁移跑完并出报告。
- Carol: 迁移期间我来盯告警面板。
- Alice: 记得把回滚 SQL 也放进同一个 PR。
- Bob: 好的，一起提交。
- Carol: 另外我周五上午 11:00 前整理完对外发版说明。`,
  },
];
