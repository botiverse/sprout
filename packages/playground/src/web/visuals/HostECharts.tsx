import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Banner } from "@pika-lab/react";
import { clampNum, sanitizeJsonValue, useSproutVisualDarkMode } from "./theme";

type EChartsModule = typeof import("echarts");
let echartsPromise: Promise<EChartsModule> | null = null;
function loadECharts(): Promise<EChartsModule> {
  echartsPromise ??= import("echarts");
  return echartsPromise;
}

const UNSAFE_TOOLTIP_KEYS = new Set(["extraCssText", "appendTo", "appendToBody", "className"]);

function hardenTooltipEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const src = entry as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (UNSAFE_TOOLTIP_KEYS.has(k)) continue;
    out[k] = v;
  }
  out.renderMode = "richText";
  out.confine = true;
  return out;
}

function hardenTooltipsRecursive(node: unknown, depth = 0): unknown {
  if (depth > 16 || !node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => hardenTooltipsRecursive(item, depth + 1));
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "tooltip") {
      out[k] = Array.isArray(v) ? v.map(hardenTooltipEntry) : hardenTooltipEntry(v);
    } else {
      out[k] = hardenTooltipsRecursive(v, depth + 1);
    }
  }
  return out;
}

export function sanitizeEChartsOption(option: Record<string, unknown>): Record<string, unknown> {
  const cloned = hardenTooltipsRecursive(sanitizeJsonValue(option)) as Record<string, unknown>;
  if (!("backgroundColor" in cloned)) {
    cloned.backgroundColor = "transparent";
  }
  return cloned;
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
  const instanceRef = useRef<import("echarts").ECharts | null>(null);
  const dark = useSproutVisualDarkMode(wrapRef);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const safeHeight = Math.round(clampNum(height, 320, 120, 720));
  const safeRenderer = renderer === "svg" ? "svg" : "canvas";

  const safeOption = useMemo(() => {
    if (!option || typeof option !== "object" || Array.isArray(option)) return null;
    return sanitizeEChartsOption(option);
  }, [option]);

  const optionJson = useMemo(() => (safeOption ? JSON.stringify(safeOption) : ""), [safeOption]);
  const latestOptionRef = useRef<Record<string, unknown> | null>(safeOption);
  latestOptionRef.current = safeOption;
  const hasOption = Boolean(safeOption);

  // Effect 1: Manage ECharts instance lifecycle ONLY when theme mode, renderer, or mount changes
  // so tab/filter/data updates transition smoothly in place with zero blank canvas flash.
  useEffect(() => {
    if (!hasOption) {
      setErrMsg(null);
      return;
    }
    const el = chartElRef.current;
    if (!el) return;
    let disposed = false;
    let ro: ResizeObserver | null = null;

    void loadECharts()
      .then((echarts) => {
        if (disposed || !chartElRef.current) return;
        const inst = echarts.init(chartElRef.current, dark ? "dark" : undefined, {
          renderer: safeRenderer,
        });
        instanceRef.current = inst;
        if (typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(() => {
            inst.resize();
          });
          ro.observe(chartElRef.current);
        }
        if (latestOptionRef.current) {
          try {
            inst.setOption(latestOptionRef.current as import("echarts").EChartsCoreOption, {
              notMerge: true,
              lazyUpdate: false,
            });
            setErrMsg(null);
          } catch (err) {
            if (!disposed) {
              setErrMsg(err instanceof Error ? err.message : String(err));
            }
          }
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
      if (instanceRef.current) {
        instanceRef.current.dispose();
        instanceRef.current = null;
      }
    };
  }, [hasOption, dark, safeRenderer]);

  // Effect 2: Apply option updates in place on the live instance without disposing it.
  useEffect(() => {
    const inst = instanceRef.current;
    if (!inst || !latestOptionRef.current) return;
    try {
      inst.setOption(latestOptionRef.current as import("echarts").EChartsCoreOption, {
        notMerge: true,
        lazyUpdate: false,
      });
      setErrMsg((prev) => {
        if (prev !== null) {
          window.requestAnimationFrame(() => instanceRef.current?.resize());
        }
        return null;
      });
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  }, [optionJson]);

  // Effect 3: Resize live instance on height-only changes without resetting chart state (zoom/legend).
  useEffect(() => {
    instanceRef.current?.resize();
  }, [safeHeight]);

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
            padding: "12px 16px",
            borderRadius: "var(--p-common-border-radius, 8px)",
            border: "1px dashed var(--sprout-border, var(--pw-alias-border-neutral))",
            color: "var(--sprout-fg-muted, var(--pw-alias-label-secondary))",
            fontSize: "var(--p-font-size-3, 12px)",
          }}
        >
          ECharts requires a JSON <code>option</code> object.
        </div>
      ) : (
        <>
          {errMsg ? (
            <Banner type="error" bordered title="Chart render error">
              {errMsg}
            </Banner>
          ) : null}
          <div
            ref={chartElRef}
            style={{
              display: errMsg ? "none" : "block",
              width: "100%",
              height: `${safeHeight}px`,
            }}
          />
        </>
      )}
    </div>
  );
}
