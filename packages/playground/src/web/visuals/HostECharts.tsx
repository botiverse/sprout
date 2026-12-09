import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { clampNum, sanitizeJsonValue, useSproutVisualDarkMode } from "./theme";

type EChartsModule = typeof import("echarts");
let echartsPromise: Promise<EChartsModule> | null = null;
function loadECharts(): Promise<EChartsModule> {
  echartsPromise ??= import("echarts");
  return echartsPromise;
}

export interface HostEChartsProps {
  readonly option?: Record<string, unknown>;
  readonly height?: number;
  readonly renderer?: "canvas" | "svg";
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly "aria-label"?: string;
}

export function HostECharts({
  option,
  height = 320,
  renderer = "canvas",
  className,
  style,
  "aria-label": ariaLabel,
}: HostEChartsProps): ReactNode {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const chartElRef = useRef<HTMLDivElement | null>(null);
  const dark = useSproutVisualDarkMode(wrapRef);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const safeHeight = Math.round(clampNum(height, 320, 120, 720));
  const safeRenderer = renderer === "svg" ? "svg" : "canvas";

  const safeOption = useMemo(() => {
    if (!option || typeof option !== "object" || Array.isArray(option)) return null;
    const cloned = sanitizeJsonValue(option) as Record<string, unknown>;
    if (!("backgroundColor" in cloned)) {
      cloned.backgroundColor = "transparent";
    }
    return cloned;
  }, [option]);

  const optionJson = useMemo(() => (safeOption ? JSON.stringify(safeOption) : ""), [safeOption]);

  useEffect(() => {
    const el = chartElRef.current;
    if (!el || !safeOption) return;
    let disposed = false;
    let instance: import("echarts").ECharts | null = null;
    let ro: ResizeObserver | null = null;

    void loadECharts()
      .then((echarts) => {
        if (disposed || !chartElRef.current) return;
        instance = echarts.init(chartElRef.current, dark ? "dark" : undefined, {
          renderer: safeRenderer,
        });
        instance.setOption(safeOption as import("echarts").EChartsCoreOption, {
          notMerge: true,
          lazyUpdate: false,
        });
        setErrMsg(null);
        if (typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(() => {
            instance?.resize();
          });
          ro.observe(chartElRef.current);
        }
      })
      .catch((err) => {
        if (!disposed) {
          setErrMsg(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      disposed = true;
      ro?.disconnect();
      instance?.dispose();
    };
    // Keyed on serialized safeOption so identical JSON options don't re-init the chart unnecessarily.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [optionJson, dark, safeRenderer]);

  return (
    <div
      ref={wrapRef}
      className={className}
      data-sprout-echarts="true"
      data-echarts-theme={dark ? "dark" : "light"}
      role="img"
      aria-label={ariaLabel ?? "Interactive ECharts chart"}
      style={{
        width: "100%",
        minWidth: 0,
        position: "relative",
        ...style,
      }}
    >
      {!safeOption ? (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: 8,
            border: "1px dashed var(--sprout-border, #d4d4d8)",
            color: "var(--sprout-fg-muted, #71717a)",
            fontSize: 12,
          }}
        >
          ECharts requires a JSON <code>option</code> object.
        </div>
      ) : errMsg ? (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: 8,
            border: "1px solid var(--sprout-danger, #d03050)",
            color: "var(--sprout-danger, #d03050)",
            fontSize: 12,
          }}
        >
          ECharts render error: {errMsg}
        </div>
      ) : (
        <div ref={chartElRef} style={{ width: "100%", height: `${safeHeight}px` }} />
      )}
    </div>
  );
}
