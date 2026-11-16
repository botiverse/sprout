/**
 * Which view the address asks for. The chat is the page; `#/dev` is the developer tools
 * (the earlier page, unchanged: source editor, samples, hostile samples, offline replay,
 * toggles). The access token and the transport stay in the fragment on both.
 */
import { useEffect, useState } from "react";
import { App } from "./App";
import { ChatApp } from "./chat/ChatApp";

const isDev = (hash: string): boolean => /^#\/dev(?:&|$)/.test(hash);
/** The fragment's parameters (token, transport) without the route. */
const params = (hash: string): string => hash.replace(/^#/, "").replace(/^\/dev/, "").replace(/^&/, "");

export function Root() {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const change = () => setHash(window.location.hash);
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const rest = params(hash);
  if (isDev(hash)) {
    return (
      <>
        <div className="dev-back"><a href={`#${rest}`} data-testid="chat-link">← Back to the chat</a><span>Developer tools: one block, its source, the samples and the hostile samples.</span></div>
        <App />
      </>
    );
  }
  return <ChatApp devHref={`#/dev${rest ? `&${rest}` : ""}`} />;
}
