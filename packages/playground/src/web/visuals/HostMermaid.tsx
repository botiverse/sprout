import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Banner, ScrollArea } from "@pika-lab/react";
import { clampNum, useSproutVisualDarkMode } from "./theme";

type MermaidModule = typeof import("mermaid");
let mermaidPromise: Promise<MermaidModule> | null = null;
function loadMermaid(): Promise<MermaidModule> {
  mermaidPromise ??= import("mermaid");
  return mermaidPromise;
}

const DEFAULT_MERMAID_MAX_HEIGHT = 380;
const MIN_MERMAID_STAGE_HEIGHT = 200;

export interface HostMermaidProps {
  readonly code?: string;
  readonly chart?: string;
  readonly children?: ReactNode;
  readonly height?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly "aria-label"?: string;
}

export function HostMermaid({
  code,
  chart,
  children,
  height,
  className,
  style,
  "aria-label": ariaLabel,
}: HostMermaidProps): ReactNode {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgHostRef = useRef<HTMLDivElement | null>(null);
  const rawId = useId();
  const safeId = useMemo(() => `sp_mmd_${rawId.replace(/[^A-Za-z0-9_]/g, "")}`, [rawId]);
  const dark = useSproutVisualDarkMode(wrapRef);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [isWideDiagram, setIsWideDiagram] = useState(false);

  const maxStageH =
    typeof height === "number" && Number.isFinite(height)
      ? Math.round(clampNum(height, DEFAULT_MERMAID_MAX_HEIGHT, 120, 900))
      : DEFAULT_MERMAID_MAX_HEIGHT;

  // High-water stage height prevents the card and its tabs from jumping vertically when
  // switching between tall vertical (TD) and compact horizontal (LR) Mermaid presets.
  const [stableMinH, setStableMinH] = useState<number>(() =>
    Math.min(maxStageH, MIN_MERMAID_STAGE_HEIGHT),
  );

  const diagramText = useMemo(() => {
    if (typeof code === "string" && code.trim()) return code.trim();
    if (typeof chart === "string" && chart.trim()) return chart.trim();
    if (typeof children === "string" && children.trim()) return children.trim();
    if (Array.isArray(children)) {
      const joined = children.filter((c): c is string => typeof c === "string").join("").trim();
      if (joined) return joined;
    }
    return "";
  }, [code, chart, children]);

  useEffect(() => {
    const host = svgHostRef.current;
    if (!host || !diagramText) {
      setReady(false);
      setIsWideDiagram(false);
      return;
    }
    let cancelled = false;
    let rafId = 0;

    void loadMermaid()
      .then(async (mod) => {
        if (cancelled) return;
        const mmd = mod.default;
        const computedFont =
          typeof document !== "undefined"
            ? getComputedStyle(document.documentElement).getPropertyValue("--p-font-sans").trim()
            : "";
        mmd.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: dark ? "dark" : "default",
          fontFamily: computedFont || "system-ui, -apple-system, sans-serif",
        });
        const renderId = `${safeId}_${dark ? "d" : "l"}_${Date.now().toString(36)}`;
        const { svg } = await mmd.render(renderId, diagramText);
        if (cancelled || !svgHostRef.current) return;
        const parser = new DOMParser();
        const doc = parser.parseFromString(svg, "image/svg+xml");
        const svgEl = doc.querySelector("svg");
        if (!svgEl) {
          setErrMsg("Mermaid returned empty SVG");
          setReady(false);
          setIsWideDiagram(false);
          return;
        }
        for (const bad of svgEl.querySelectorAll("script")) bad.remove();
        const vbParts = (svgEl.getAttribute("viewBox") ?? "")
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        const vbW = vbParts.length === 4 && Number.isFinite(vbParts[2]) && vbParts[2]! > 0 ? vbParts[2]! : 0;
        const vbH = vbParts.length === 4 && Number.isFinite(vbParts[3]) && vbParts[3]! > 0 ? vbParts[3]! : 0;
        const wideDiagram = vbW > 0 && vbH > 0 && vbW / vbH > 2.0;
        setIsWideDiagram(wideDiagram);
        if (vbW > 0 && vbH > 0) {
          const scale = vbH > maxStageH ? maxStageH / vbH : 1;
          const targetH = Math.max(1, Math.round(vbH * scale));
          const targetW = Math.max(1, Math.round(vbW * scale));
          svgEl.setAttribute("width", String(targetW));
          svgEl.setAttribute("height", String(targetH));
          svgEl.style.width = `${targetW}px`;
          svgEl.style.height = "auto";
          // Keep standard diagrams responsive inside narrow panes while allowing wide LR/Gantt
          // diagrams to scroll horizontally rather than shrinking into unreadable text.
          svgEl.style.maxWidth = wideDiagram ? "none" : "100%";
          svgEl.style.maxHeight = `${maxStageH}px`;
          svgEl.style.flex = "none";
          svgEl.style.marginInline = "auto";
        } else {
          svgEl.style.maxWidth = "100%";
          svgEl.style.maxHeight = `${maxStageH}px`;
          svgEl.style.width = "auto";
          svgEl.style.height = "auto";
          svgEl.style.marginInline = "auto";
        }
        const imported = document.importNode(svgEl, true);
        svgHostRef.current.replaceChildren(imported);
        setErrMsg(null);
        setReady(true);

        rafId = window.requestAnimationFrame(() => {
          if (cancelled || !svgHostRef.current) return;
          const rendered = svgHostRef.current.querySelector("svg");
          if (!rendered) return;
          const measured = Math.ceil(rendered.getBoundingClientRect().height);
          if (measured > 0) {
            const clamped = Math.min(maxStageH, Math.max(MIN_MERMAID_STAGE_HEIGHT, measured));
            setStableMinH((prev) => Math.max(prev, clamped));
          }
        });
      })
      .catch((err) => {
        if (!cancelled) {
          setErrMsg(err instanceof Error ? err.message : String(err));
          setReady(false);
          setIsWideDiagram(false);
        }
      });

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [diagramText, dark, safeId, maxStageH]);

  const effectiveMinH = Math.min(stableMinH, maxStageH);

  const diagramBody = (
    <>
      {!diagramText ? (
        <div
          style={{
            fontSize: "var(--p-font-size-3, 12px)",
            color: "var(--sprout-fg-muted, var(--pw-alias-label-secondary))",
          }}
        >
          Mermaid requires a diagram definition via <code>code</code> prop or text child.
        </div>
      ) : errMsg ? (
        <Banner type="error" bordered title="Diagram syntax error">
          {errMsg}
        </Banner>
      ) : null}
      <div
        ref={svgHostRef}
        style={{
          display: errMsg || !diagramText ? "none" : "flex",
          alignItems: "center",
          width: "100%",
          minHeight: `${effectiveMinH}px`,
        }}
      />
    </>
  );

  return (
    <div
      ref={wrapRef}
      className={className}
      data-sprout-mermaid="true"
      data-mermaid-ready={ready ? "true" : "false"}
      role="img"
      aria-label={ariaLabel ?? "Mermaid diagram"}
      style={{
        width: "100%",
        minWidth: 0,
        padding: "12px",
        borderRadius: "var(--p-common-border-radius, 8px)",
        border: "1px solid var(--sprout-border, var(--pw-alias-border-neutral))",
        background: "var(--sprout-bg-raised, var(--pw-alias-surface-neutral))",
        ...style,
      }}
    >
      <ScrollArea
        orientation="horizontal"
        size="small"
        contentStyle={{ width: isWideDiagram && ready && !errMsg ? "max-content" : "100%", minWidth: "100%" }}
      >
        {diagramBody}
      </ScrollArea>
    </div>
  );
}
