/**
 * What the page says while the server does not accept it, BY THE CAUSE of the refusal
 * that stands (serverClient.ts, AccessCause). One table, so that the banner, the composer,
 * a block's lines and the result of "Check again" cannot disagree about why.
 *
 * The rule: the hint about the access token / the link is said ONLY for "authentication".
 * A refusal is not "wrong token" because it is a refusal: "authorization" is "no
 * permission", "host-policy" is the host's rule about where a page may submit from, and a
 * refusal whose kind is not known is said neutrally (it cannot be submitted right now;
 * nothing was sent). None of them says that anything done BEFORE was refused.
 */
import type { AccessCause } from "./serverClient";

export interface AccessWords {
  bannerTitle: string;
  bannerDescription: string;
  /** Under the composer. */
  composer: string;
  /** The line under an interface while it lasts. */
  block: string;
  /** "Check again" could not ask. */
  check: string;
  /** Why a change was not sent ("That change was not saved: <this>."). */
  write: string;
  /** Why a request to the agent was not sent ("Nothing was sent to the agent: <this>."). */
  action: string;
}

const NOT_REFUSED_BEFORE = "What you did before is not refused by that.";
const WORDS: Record<AccessCause, AccessWords> = {
  authentication: {
    bannerTitle: "This link's access token was not accepted",
    bannerDescription: "The server may have been restarted with a new token. Open the page again with the address it printed. Nothing is sent from this page until then; what you did before is not refused by this.",
    composer: "This link's access token was not accepted, so nothing can be sent. Open the page again with the address the server printed.",
    block: `Paused: the server does not accept this page's access token, so nothing you do here is sent or saved for now. ${NOT_REFUSED_BEFORE}`,
    check: "Still unconfirmed. It cannot be checked right now: the server does not accept this page's access token. Nothing was sent again.",
    write: "the server does not accept this page's access token, so it was not sent",
    action: "the server does not accept this page's access token",
  },
  authorization: {
    bannerTitle: "This page has no permission here",
    bannerDescription: "The server knows this page and does not permit it to send or change anything. Nothing is sent from this page while that is so; what you did before is not refused by this.",
    composer: "This page has no permission to send here, so nothing can be sent.",
    block: `Paused: this page has no permission here, so nothing you do here is sent or saved for now. ${NOT_REFUSED_BEFORE}`,
    check: "Still unconfirmed. It cannot be checked right now: this page has no permission here. Nothing was sent again.",
    write: "this page has no permission to change this, so it was not sent",
    action: "this page has no permission to ask from here",
  },
  "host-policy": {
    bannerTitle: "The host does not allow this page to submit from here",
    bannerDescription: "The server only takes requests from where its own rule allows (for this demo: the machine it runs on). Nothing is sent from this page while that is so; what you did before is not refused by this.",
    composer: "The host does not allow this page to submit from here, so nothing can be sent.",
    block: `Paused: the host does not allow this page to submit from here, so nothing you do here is sent or saved for now. ${NOT_REFUSED_BEFORE}`,
    check: "Still unconfirmed. It cannot be checked right now: the host does not allow this page to ask from here. Nothing was sent again.",
    write: "the host does not allow this page to submit from here, so it was not sent",
    action: "the host does not allow this page to submit from here",
  },
  unknown: {
    bannerTitle: "The server is not taking this page's requests right now",
    bannerDescription: "It refused one, and did not say why. Nothing is sent from this page until it takes them again; what you did before is not refused by this.",
    composer: "This can't be submitted right now; nothing was sent.",
    block: `Paused: nothing you do here can be submitted right now, so it is not sent or saved. ${NOT_REFUSED_BEFORE}`,
    check: "Still unconfirmed. It cannot be checked right now. Nothing was sent again.",
    write: "this can't be submitted right now, so it was not sent",
    action: "this can't be submitted right now",
  },
};

/** The words for a cause. No cause known (null, undefined): the neutral ones. */
export const accessWords = (cause: AccessCause | null | undefined): AccessWords => WORDS[cause ?? "unknown"];
/** The causes, for a table of every one. */
export const ACCESS_CAUSES = Object.keys(WORDS) as AccessCause[];
