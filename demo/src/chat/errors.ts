/**
 * What a person is told when the server says no, in their words rather than the wire's.
 * `place`: a "banner" stays (a condition: nothing works until it changes); a "toast" is
 * the receipt of one thing that did not happen.
 */
export interface Notice {
  place: "banner" | "toast";
  tone: "warning" | "error";
  title: string;
  description: string;
}

export function sendFailure(error: { status?: number; code?: string; message?: string }): Notice {
  const said = (error.message ?? "").trim();
  const sentence = said ? (/[.!?…]$/.test(said) ? said : `${said}.`) : "";
  const upper = sentence ? sentence[0]!.toUpperCase() + sentence.slice(1) : "";
  // The request was out while the server came back with another log (ServerConnection.logEpoch).
  if (error.code === "LOG_REPLACED") return { place: "toast", tone: "warning", title: "Not sent: the server was restarted", description: "It came back with another message log while your message was on its way. Your message is still in the box; send it again." };
  // The message was sent about an interface (target.ts) that the server does not have in this channel.
  if (error.status === 404 && error.code === "NOT_FOUND") return { place: "toast", tone: "warning", title: "Not sent: that interface is not there any more", description: "The message it was in is gone from this channel, so there is nothing to change. Your words are still in the box; send them as a new message." };
  // The server is up and takes no changes (durability.ts). The banner says why; this is the receipt of one send.
  if (error.status === 503 && error.code === "NOT_READY") return { place: "toast", tone: "warning", title: "Not sent: the server is not taking changes", description: "It has to be started again first. Your message is still in the box." };
  // Never shown as a failure by the channel (the message's row says "unconfirmed"); here for completeness.
  if (error.status === 503 && error.code === "RESULT_UNCONFIRMED") return { place: "toast", tone: "warning", title: "Unconfirmed", description: "The server could not confirm that it saved your message. It may be there after the server is started again; do not write it a second time yet." };
  switch (error.status) {
    case 0:
      return { place: "banner", tone: "warning", title: "Can't reach the demo server", description: "Your message was not sent. It is still in the box; send it again when the server is back." };
    case 401:
      return { place: "banner", tone: "warning", title: "This link's access token was not accepted", description: "The server may have been restarted with a new token. Open the page again with the address it printed." };
    case 403:
      return { place: "banner", tone: "warning", title: "The server refused this page", description: "It only answers pages opened on this machine's own address." };
    case 429:
      return { place: "toast", tone: "warning", title: "Not sent: the server is at a limit", description: upper || "Try again in a moment." };
    case 409:
      return { place: "toast", tone: "warning", title: "Not sent", description: "The server already has another message under this one's id. Send it again: it goes out as a new message." };
    case 413:
      return { place: "toast", tone: "warning", title: "Not sent: the message is too long", description: upper || "Shorten it and send again." };
    case 503:
      return { place: "toast", tone: "error", title: "Not sent: the server could not save it", description: "Nothing was changed. Try again." };
    default:
      return { place: "toast", tone: "error", title: "Not sent", description: upper || "The server could not handle the message." };
  }
}
