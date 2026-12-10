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
      return;
    }
    let cancelled = false;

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
          return;
        }
        for (const bad of svgEl.querySelectorAll("script")) bad.remove();
        svgEl.style.maxWidth = "100%";
        svgEl.style.height = "auto";
        svgHostRef.current.replaceChildren(document.importNode(svgEl, true));
        setErrMsg(null);
        setReady(true);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrMsg(err instanceof Error ? err.message : String(err));
          setReady(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [diagramText, dark, safeId]);

  const maxH = typeof height === "number" && Number.isFinite(height) ? clampNum(height, 420, 120, 900) : undefined;

  const diagramBody = (
    <>
      {!diagramText ? (
        <div style={{ fontSize: "var(--p-font-size-3, 12px)", color: "var(--sprout-fg-muted, var(--pw-alias-label-secondary))" }}>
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
          justifyContent: "center",
          width: "100%",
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
      {maxH ? (
        <ScrollArea orientation="both" size="small" style={{ maxHeight: `${maxH}px` }}>
          {diagramBody}
        </ScrollArea>
      ) : (
        <ScrollArea orientation="horizontal" size="small">
          {diagramBody}
        </ScrollArea>
      )}
    </div>
  );
}
