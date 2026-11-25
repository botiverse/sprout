import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { RAFT_UI_COMPONENTS } from "@sprout/catalog-raft-ui";
import { Sprout, SproutTree } from "@sprout/react";
import type { ChatSendPayload, Diagnostic, JsonValue, SurfaceFrame } from "@sprout/react";
import { DEMO_SAMPLES } from "./samples";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
}

interface ParsedSegment {
  kind: "text" | "sprout";
  content: string;
  closed: boolean;
}

function parseMessageContent(text: string): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  const fenceOpen = /```(?:sprout|genui)[^\n]*\n/g;
  let cursor = 0;
  for (const match of text.matchAll(fenceOpen)) {
    const start = match.index;
    if (start < cursor) continue;
    if (start > cursor) segments.push({ kind: "text", content: text.slice(cursor, start), closed: true });
    const codeStart = start + match[0].length;
    const closeIdx = text.indexOf("\n```", codeStart);
    if (closeIdx >= 0) {
      segments.push({ kind: "sprout", content: text.slice(codeStart, closeIdx), closed: true });
      cursor = closeIdx + 4;
    } else {
      segments.push({ kind: "sprout", content: text.slice(codeStart), closed: false });
      cursor = text.length;
    }
  }
  if (cursor < text.length) segments.push({ kind: "text", content: text.slice(cursor), closed: true });
  return segments;
}

function readToken(): string {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const fromHash = hash.get("token");
  if (fromHash) {
    sessionStorage.setItem("sprout_token", fromHash);
    return fromHash;
  }
  return sessionStorage.getItem("sprout_token") ?? "";
}

export function App(): ReactNode {
  const [tab, setTab] = useState<"lab" | "chat">("lab");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [reducedMotion, setReducedMotion] = useState(false);

  // ---- Lab state ----
  const [sampleId, setSampleId] = useState(DEMO_SAMPLES[0]!.id);
  const [source, setSource] = useState(DEMO_SAMPLES[0]!.source);
  const [streamLen, setStreamLen] = useState<number | null>(null);
  const [labSharedState, setLabSharedState] = useState<Record<string, JsonValue>>({});
  const [labFrame, setLabFrame] = useState<SurfaceFrame | null>(null);
  const [labDiagnostics, setLabDiagnostics] = useState<readonly Diagnostic[]>([]);
  const [labEvents, setLabEvents] = useState<string[]>([]);
  const [showSnapshot, setShowSnapshot] = useState(false);
  const streamTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const pushLabEvent = useCallback((line: string) => {
    setLabEvents((prev) => [`[${new Date().toLocaleTimeString()}] ${line}`, ...prev].slice(0, 20));
  }, []);

  const stopStream = useCallback(() => {
    if (streamTimerRef.current !== null) {
      clearInterval(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    setStreamLen(null);
  }, []);

  const startStreamReplay = useCallback(() => {
    stopStream();
    let pos = 12;
    setStreamLen(pos);
    streamTimerRef.current = setInterval(() => {
      pos += 20;
      if (pos >= source.length) {
        stopStream();
      } else {
        setStreamLen(pos);
      }
    }, 24);
  }, [source, stopStream]);

  useEffect(() => stopStream, [stopStream]);

  const selectSample = (id: string) => {
    stopStream();
    const found = DEMO_SAMPLES.find((s) => s.id === id);
    if (!found) return;
    setSampleId(id);
    setSource(found.source);
    setLabSharedState({});
    setLabDiagnostics([]);
    setLabEvents([]);
  };

  // ---- Chat state ----
  const [token] = useState(readToken);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [surfaceStates, setSurfaceStates] = useState<Record<string, Record<string, JsonValue>>>({});
  const [composer, setComposer] = useState("");
  const [serverStatus, setServerStatus] = useState<string>("disconnected");

  useEffect(() => {
    if (tab !== "chat") return;
    let closed = false;
    let ws: WebSocket | null = null;
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};

    void fetch("/api/state", { headers })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: { messages: ChatMessage[]; surfaceStates: Record<string, Record<string, JsonValue>>; provider: string }) => {
        if (closed) return;
        setMessages(data.messages);
        setSurfaceStates(data.surfaceStates);
        setServerStatus(`connected (${data.provider})`);
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(`${proto}//${window.location.host}/api/ws?token=${encodeURIComponent(token)}`);
        ws.onmessage = (ev) => {
          const msg = JSON.parse(String(ev.data)) as {
            type: string;
            message?: ChatMessage;
            id?: string;
            delta?: string;
            surfaceId?: string;
            state?: Record<string, JsonValue>;
          };
          if (msg.type === "message" && msg.message) {
            setMessages((prev) => [...prev, msg.message!]);
          } else if (msg.type === "chunk" && msg.id && msg.delta) {
            setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, content: m.content + msg.delta } : m)));
          } else if (msg.type === "done" && msg.id) {
            setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, streaming: false } : m)));
          } else if (msg.type === "state" && msg.surfaceId && msg.state) {
            setSurfaceStates((prev) => ({ ...prev, [msg.surfaceId!]: msg.state! }));
          } else if (msg.type === "reset") {
            setMessages([]);
            setSurfaceStates({});
          }
        };
      })
      .catch((err: unknown) => {
        if (!closed) setServerStatus(err instanceof Error ? err.message : "offline");
      });

    return () => {
      closed = true;
      ws?.close();
    };
  }, [tab, token]);

  const sendChatMessage = async (e: FormEvent) => {
    e.preventDefault();
    const text = composer.trim();
    if (!text) return;
    setComposer("");
    await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ text }),
    });
  };

  const syncSurfaceState = async (surfaceId: string, state: Record<string, JsonValue>) => {
    setSurfaceStates((prev) => ({ ...prev, [surfaceId]: state }));
    await fetch(`/api/surfaces/${encodeURIComponent(surfaceId)}/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ state }),
    });
  };

  const sendSurfaceAction = async (surfaceId: string, payload: ChatSendPayload) => {
    await fetch(`/api/surfaces/${encodeURIComponent(surfaceId)}/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
    });
  };

  const liveSource = streamLen !== null ? source.slice(0, streamLen) : source;
  const isStreaming = streamLen !== null;

  return (
    <div className="app" data-theme={theme}>
      <header className="topbar">
        <div className="brand">
          <span>🌱 Sprout</span>
          <span className="pill">JSX → QuickJS → JSON → React</span>
        </div>
        <div className="controls">
          <button type="button" className={`btn ${tab === "lab" ? "active" : ""}`} onClick={() => setTab("lab")}>
            Interactive Lab
          </button>
          <button type="button" className={`btn ${tab === "chat" ? "active" : ""}`} onClick={() => setTab("chat")}>
            Chat Playground
          </button>
          <button type="button" className="btn" onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}>
            Theme: {theme}
          </button>
          <button type="button" className={`btn ${reducedMotion ? "active" : ""}`} onClick={() => setReducedMotion((v) => !v)}>
            {reducedMotion ? "Reduced Motion: ON" : "Reduced Motion: OFF"}
          </button>
        </div>
      </header>

      {tab === "lab" ? (
        <main className="lab-grid">
          <section className="panel">
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {DEMO_SAMPLES.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={`btn ${sampleId === s.id ? "active" : ""}`}
                  onClick={() => selectSample(s.id)}
                >
                  {s.title}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 13, color: "var(--app-muted)" }}>
              {DEMO_SAMPLES.find((s) => s.id === sampleId)?.description}
            </div>
            <textarea
              className="editor"
              aria-label="JSX Source"
              value={source}
              onChange={(e) => { stopStream(); setSource(e.target.value); }}
              spellCheck={false}
            />
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn active" onClick={startStreamReplay}>
                {isStreaming ? `Streaming (${streamLen}/${source.length})` : "Replay Streaming"}
              </button>
              <button type="button" className={`btn ${showSnapshot ? "active" : ""}`} onClick={() => setShowSnapshot((v) => !v)}>
                {showSnapshot ? "Hide Zero-QuickJS Snapshot" : "Show Zero-QuickJS Snapshot"}
              </button>
            </div>
          </section>

          <section className="panel">
            <Sprout
              source={liveSource}
              streaming={isStreaming}
              components={RAFT_UI_COMPONENTS}
              sharedState={labSharedState}
              onSharedStateChange={(next) => {
                setLabSharedState(next);
                pushLabEvent(`sharedState -> ${JSON.stringify(next)}`);
              }}
              onDraft={(text) => pushLabEvent(`host.chat.draft("${text}")`)}
              onSend={(payload) => pushLabEvent(`host.chat.send(${JSON.stringify(payload)})`)}
              onOpenLink={(url) => pushLabEvent(`host.openLink("${url}")`)}
              reducedMotion={reducedMotion}
              theme={theme}
              label={`Live Surface (${labFrame ? `${labFrame.stats.nodes} nodes, rev ${labFrame.revision}` : "loading"})`}
              onFrame={setLabFrame}
              onDiagnostics={setLabDiagnostics}
              onLog={(lvl, msg) => pushLabEvent(`console.${lvl}: ${msg}`)}
            />

            {showSnapshot && labFrame ? (
              <SproutTree
                frame={labFrame}
                components={RAFT_UI_COMPONENTS}
                readOnly
                theme={theme}
                reducedMotion={reducedMotion}
                label="Zero-QuickJS Static Snapshot (@sprout/react/tree)"
              />
            ) : null}

            <div>
              <strong style={{ fontSize: 12.5 }}>Host Events</strong>
              <div className="log-box">
                {labEvents.length === 0 ? "Interact with the card to see host.chat / sharedState callbacks." : labEvents.map((l, i) => <div key={i}>{l}</div>)}
              </div>
            </div>

            {labDiagnostics.length > 0 ? (
              <div>
                <strong style={{ fontSize: 12.5 }}>Diagnostics ({labDiagnostics.length})</strong>
                <ul className="diag-list">
                  {labDiagnostics.map((d, i) => (
                    <li key={i}><code>{d.code}</code>: {d.message}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        </main>
      ) : (
        <main className="chat-wrap">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, color: "var(--app-muted)" }}>
            <span>Server: {serverStatus}</span>
            <button
              type="button"
              className="btn"
              onClick={() => void fetch("/api/reset", { method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {} })}
            >
              Reset Chat
            </button>
          </div>
          <div className="chat-list">
            {messages.length === 0 ? (
              <div className="msg">Try asking: "Build a lunch poll" or "Show a CSS Grid latency dashboard".</div>
            ) : null}
            {messages.map((m) => (
              <article key={m.id} className={`msg ${m.role}`}>
                <strong style={{ fontSize: 12, textTransform: "uppercase", color: "var(--app-muted)" }}>{m.role}</strong>
                {parseMessageContent(m.content).map((seg, idx) =>
                  seg.kind === "text" ? (
                    <div key={idx} style={{ whiteSpace: "pre-wrap", fontSize: 14 }}>{seg.content.trim()}</div>
                  ) : (
                    <Sprout
                      key={`${m.id}-${idx}`}
                      source={seg.content}
                      streaming={Boolean(m.streaming && !seg.closed)}
                      components={RAFT_UI_COMPONENTS}
                      sharedState={surfaceStates[`${m.id}-${idx}`]}
                      onSharedStateChange={(next) => void syncSurfaceState(`${m.id}-${idx}`, next)}
                      onDraft={(draft) => setComposer(draft)}
                      onSend={(payload) => void sendSurfaceAction(`${m.id}-${idx}`, payload)}
                      onOpenLink={(url) => window.open(url, "_blank", "noopener,noreferrer")}
                      reducedMotion={reducedMotion}
                      theme={theme}
                      label={m.streaming && !seg.closed ? "Streaming UI" : "Sprout UI"}
                    />
                  ),
                )}
              </article>
            ))}
          </div>
          <form className="composer" onSubmit={(e) => void sendChatMessage(e)}>
            <input
              placeholder="Ask the agent to generate an interactive UI…"
              value={composer}
              onChange={(e) => setComposer(e.target.value)}
            />
            <button type="submit" className="btn active">Send</button>
          </form>
        </main>
      )}
    </div>
  );
}
