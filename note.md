# Sprout 设计备忘与核心哲学

> `botiverse/sprout` 的架构原则与产品边界。

1. **回归极简本质（`JSX → QuickJS 迷你 React → JSON 树 → 宿主渲染`）**
   - Sprout 的原理很简单：把 Agent 写的 React/JSX 代码（支持边流式输出边编译，也支持整段交付）放进轻量 QuickJS 沙箱同步跑出一棵纯数据 JSON 界面树，过一道统一安全清洗，再交给宿主渲染出来。
   - 核心库保持小巧、克制、可读，不夹带任何特定产品的业务逻辑，也不在核心库里塞笨重的分布式状态中间件。

2. **宿主约定设计系统，在此之外任意自由表达**
   - 宿主可以按自己的产品风格声明一套设计系统组件目录——比如在 Raft 环境里约定使用 Raft Design（`@botiverse/raft-ui`），在 Pika 环境里约定使用 Pika（`@pika-lab/react`），也可以不注册任何组件库直接纯写。
   - 在宿主约定组件之外，全面放开任意安全的 HTML、CSS（Flexbox、CSS Grid、渐变、阴影、过渡动画、作用域隔离 `<style>`、`@keyframes`、媒体/容器查询、`--sprout-*` 语义主题变量）与内联 SVG——绝不把 Agent 锁死在只能写二十来个属性的牢笼里。

3. **一套渲染器通吃全端，静态展示不加载沙箱**
   - 既然支持任意安全 HTML/CSS 是硬需求，就统一用浏览器排版引擎：Web 端直接使用 `@sprout/react`，移动端（Android / iOS）在断网、禁脚本的受限本地 WebView 中复用同一套渲染产物，彻底消除双端重复实现与表现差异。
   - 聊天历史里的只读卡片或服务端下发的静态快照，走独立入口 `@sprout/react/tree` 直接画图，**完全不加载也不启动 QuickJS**。

4. **硬安全底线 + 极简两函数通信桥**
   - 未受信任的界面代码永远摸不到真实 DOM、网络、Cookie 或宿主存储；QuickJS 层强制内存、栈深与单次执行 CPU 超时中断，并冻结宿主接口与内置原型。
   - 只有真实用户点击/输入事件（`origin === "event"`）才能调用 `host.chat.draft(text)`、`host.chat.send({ text?, action?, data? })`、`host.openLink(url)` 或修改 `useSharedState`；渲染阶段、副作用和定时器一律禁止触发外部动作。
   - `host.chat.send` 的 `text` 参数保持可选：需要发公开消息时带 `text`，投票/认领等安静动作只传 `{ action, data }` 不刷屏，且默认经过沙箱外的宿主确认条。

5. **宿主无关的通用 AX（Agent Experience）**
   - Raft 只是 Sprout 的其中一个使用场景。Sprout 面向任意 Agent 的核心体验有三件事：在真正需要交互的时机才生成界面（不硬造花架子）、靠极简写作契约与精准短诊断一次写出真能交互且深浅色不崩的界面、以及用省 token 且防提示词注入的格式把用户提交和共享状态回流给 Agent。

6. **宿主掌握存储与主题**
   - Sprout 不绑定 Raft、PostgreSQL 或任何特定后端。多人共享状态通过简单的 `(sharedState, onSharedStateChange)` 回调交给宿主同步与落盘；明暗主题切换纯走 CSS 自定义属性（`--sprout-*`），切主题零沙箱重算。
