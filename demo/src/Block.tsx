/**
 * One block of the page: a SproutSurface in its host frame, with what the page shows
 * around it (the diagnostics the surface reported and the timings of its session calls).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RAFT_UI_CATALOG, RAFT_UI_RENDERERS } from "@genui/catalog-raft-ui";
import type { Diagnostic, Profile } from "@genui/protocol";
import { SproutSurface } from "@genui/renderer-react";
import type { SourceStream, SproutCallKind, SproutHostAdapters, SproutResultInfo, SproutTiming } from "@genui/renderer-react";
import { PRIMITIVES } from "./primitives";
import type { FrameResult, Prepared } from "@genui/session";
import type { SurfaceIdentity } from "@sprout-ui/state-action";
import { createPaneHost } from "./hostAdapter";
import type { StateLogEntry } from "./hostAdapter";
import type { ServerConnection } from "./serverClient";
import { TimingStats } from "./timing";
import type { TimingRow } from "./timing";

export interface BlockOptions {
  profile: Profile;
  cells: boolean;
  coalesce: boolean;
}

export interface BlockProps {
  engine: Prepared;
  surfaceId: string;
  /** The host's label of the frame: where the content comes from. */
  label: ReactNode;
  source?: string;
  /** Whose revision `source` is. This page's whole sources are its own (samples, the
   *  editor's text, fixtures): "local", the default here. A stream's runs carry their own. */
  sourceRevision?: number | "local";
  stream?: SourceStream;
  options: BlockOptions;
  host: SproutHostAdapters;
  /** Show the diagnostics list open. */
  openDiagnostics?: boolean;
  /** Shared state and actions through demo-server, as this viewer. The pane's adapter
   *  lives as long as this Block: give the Block a new key when its surface is remade. */
  server?: { connection: ServerConnection; identity: SurfaceIdentity; viewerId: string; latency(): number; log(entry: StateLogEntry): void };
}

interface Entry {
  n: number;
  kind: string;
  diagnostic: Diagnostic;
}

const MAX_ENTRIES = 60;
const ms = (value: number): string => value.toFixed(value < 10 ? 2 : 1);

function TimingTable({ rows }: { rows: TimingRow[] }) {
  if (rows.length === 0) return <div className="muted">no session calls yet</div>;
  const order: SproutCallKind[] = ["source", "append", "deferred", "finish", "dispatch", "tick", "state", "result"];
  const sorted = [...rows].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  return (
    <table>
      <thead>
        <tr>
          <th>session call</th>
          <th>calls</th>
          <th>frames</th>
          <th>p50 ms</th>
          <th>p95 ms</th>
          <th>max ms</th>
          <th>React commit p95 ms</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((row) => (
          <tr key={row.kind}>
            <td>{row.kind}</td>
            <td>{row.calls}</td>
            <td>{row.frames}</td>
            <td>{ms(row.p50)}</td>
            <td>{ms(row.p95)}</td>
            <td>{ms(row.max)}</td>
            <td>{row.frames ? ms(row.commitP95) : "-"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Block({ engine, surfaceId, label, source, sourceRevision, stream, options, host, openDiagnostics = false, server }: BlockProps) {
  // One coordinator per mounted surface (hostAdapter.ts); read once, at mount.
  const [pane] = useState(() => (server ? createPaneHost(server) : null));
  useEffect(() => () => pane?.dispose(), [pane]);
  const fullHost = useMemo(() => (pane ? { ...host, ...pane.adapters } : host), [host, pane]);
  // Diagnostics and timings arrive inside the surface's synchronous calls (many per
  // second while a source streams): they are collected in refs and drawn on a timer, so
  // the readout does not add renders to the path it measures.
  const stats = useRef<TimingStats | null>(null);
  stats.current ??= new TimingStats();
  const entries = useRef<Entry[]>([]);
  const counter = useRef(0);
  const info = useRef<{ status: string; nodes: number; frames: number; epoch: number }>({ status: "empty", nodes: 0, frames: 0, epoch: 0 });
  const dirty = useRef(false);
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => {
      if (!dirty.current) return;
      dirty.current = false;
      setTick((n) => n + 1);
    }, 250);
    return () => clearInterval(id);
  }, []);

  const onDiagnostics = useCallback((diagnostics: readonly Diagnostic[], context: { kind: string }) => {
    for (const diagnostic of diagnostics) entries.current.push({ n: ++counter.current, kind: context.kind, diagnostic });
    if (entries.current.length > MAX_ENTRIES) entries.current.splice(0, entries.current.length - MAX_ENTRIES);
    dirty.current = true;
  }, []);
  const onTiming = useCallback((timing: SproutTiming) => {
    stats.current!.add(timing);
    dirty.current = true;
  }, []);
  const onResult = useCallback((result: FrameResult, kind: SproutCallKind, resultInfo: SproutResultInfo) => {
    pane?.onResult(result, kind, resultInfo);
    info.current.status = result.status;
    if (result.frame) {
      info.current.nodes = result.frame.stats.nodes;
      info.current.frames++;
      info.current.epoch = result.frame.envelope.runtimeEpoch;
    }
    dirty.current = true;
  }, [pane]);
  const clear = useCallback(() => {
    stats.current!.clear();
    entries.current = [];
    info.current.frames = 0;
    setTick((n) => n + 1);
  }, []);

  const compiler = useMemo(() => ({ incremental: true, cells: options.cells }), [options.cells]);
  const shown = entries.current;
  return (
    <div>
      {/* Real input events inside this element are the gestures an action needs (hostAdapter.ts). */}
      <div ref={pane ? pane.attach : undefined}>
      <SproutSurface
        engine={engine}
        surfaceId={surfaceId}
        surfaceGeneration={server?.identity.surfaceGeneration}
        catalog={RAFT_UI_CATALOG}
        components={RAFT_UI_RENDERERS}
        profile={options.profile}
        primitivesVersion={PRIMITIVES}
        compiler={compiler}
        scheduling={options.coalesce ? "coalescePerFrame" : "immediate"}
        source={stream ? undefined : source}
        sourceRevision={stream ? undefined : (sourceRevision ?? "local")}
        stream={stream}
        host={fullHost}
        label={label}
        maxHeight="80vh"
        onDiagnostics={onDiagnostics}
        onTiming={onTiming}
        onResult={onResult}
      />
      </div>
      <details className="readout" open={openDiagnostics}>
        <summary>
          <span data-testid="block-status" data-status={info.current.status} data-nodes={info.current.nodes} data-codes={[...new Set(shown.map((entry) => entry.diagnostic.code))].join(",")}>
          status <b>{info.current.status}</b> · {info.current.nodes} nodes · {info.current.frames} frames · runtime epoch {info.current.epoch} · profile {options.profile}
          {options.cells ? " · cells + references" : ""}
          {options.coalesce ? " · coalescePerFrame" : ""}{" "}
          </span>
        </summary>
        <button type="button" className="plain-button" onClick={clear}>clear readout</button>
        <TimingTable rows={stats.current.rows()} />
        <details className="diag" open={openDiagnostics}>
          <summary>
            diagnostics ({counter.current} so far{shown.length < counter.current ? `, last ${shown.length} shown` : ""})
          </summary>
          {shown.length === 0 ? <div className="muted">none</div> : null}
          {shown.map((entry) => (
            <div key={entry.n}>
              <span className="muted">#{entry.n} {entry.kind}</span> <span className="code">{entry.diagnostic.code}</span> <span className="muted">[{entry.diagnostic.phase}{entry.diagnostic.line === undefined ? "" : `, line ${entry.diagnostic.line}`}{entry.diagnostic.origin ? `, ${entry.diagnostic.origin}` : ""}{entry.diagnostic.incomplete ? ", expected: unfinished source" : ""}]</span> {entry.diagnostic.message}
            </div>
          ))}
        </details>
      </details>
    </div>
  );
}
