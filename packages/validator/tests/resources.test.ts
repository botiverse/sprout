// The checks on both sides of the host's resource resolver (rulings 8 and 11), as
// functions: what an inline picture is, what a resolver's answer may be, what of the
// guest's text the resolver is asked about. The frame-level cases are the vectors
// (protocol/vectors/resources-semantic.json).
import { describe, expect, it } from "vitest";
import { MAX_INLINE_IMAGE_SIDE, checkResolvedResource, guestResourceUrl, inlineImage, scopedClass, scopeCss } from "../src/index";

declare function btoa(data: string): string;
const b64 = (bytes: number[]): string => btoa(String.fromCharCode(...bytes));
/** The character codes of an ASCII text. */
const chars = (text: string): number[] => [...text].map((ch) => ch.charCodeAt(0));
const be = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
/** A PNG signature and an IHDR chunk that declares this size (the rest of the file is not looked at). */
const png = (width: number, height: number, extra: number[] = []): string => `data:image/png;base64,${b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be(width), ...be(height), 8, 6, 0, 0, 0, 0, 0, 0, 0, ...extra])}`;
const jpeg = (width: number, height: number): string => `data:image/jpeg;base64,${b64([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 0, 0, 0])}`;
const webpLossy = (width: number, height: number, tag = "VP8 "): string =>
  `data:image/webp;base64,${b64([...chars("RIFF"), 0, 0, 0, 0, ...chars("WEBP"), ...chars(tag), 0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, width & 255, width >> 8, height & 255, height >> 8, 0, 0])}`;

describe("inlineImage", () => {
  it("takes a PNG, a JPEG and a WebP whose bytes are of the declared type and whose declared size is inside the budget", () => {
    for (const url of [png(1, 1), png(1024, 1024), jpeg(640, 480), webpLossy(320, 200)]) expect(inlineImage(url), url.slice(0, 40)).toBe(url);
    expect(MAX_INLINE_IMAGE_SIDE).toBe(2048);
  });
  it("refuses: over the pixel budget, a size of 0, a type that is not the bytes', other types, no base64, an animated PNG or WebP, more than 8000 characters", () => {
    expect(inlineImage(png(30000, 30000))).toBeUndefined();
    expect(inlineImage(png(2049, 1))).toBeUndefined();
    expect(inlineImage(png(2048, 2048))).toBeUndefined(); // 4 M pixels: over 1 M in all
    expect(inlineImage(png(0, 10))).toBeUndefined();
    expect(inlineImage(png(1, 1).replace("image/png", "image/jpeg"))).toBeUndefined();
    expect(inlineImage(jpeg(10, 10).replace("image/jpeg", "image/webp"))).toBeUndefined();
    expect(inlineImage("data:image/svg+xml;base64,PHN2Zy8+")).toBeUndefined();
    expect(inlineImage("data:image/svg+xml,<svg/>")).toBeUndefined();
    expect(inlineImage("data:image/gif;base64,R0lGODlhAQABAAAAACw=")).toBeUndefined();
    expect(inlineImage("data:image/png,rawbytes")).toBeUndefined();
    expect(inlineImage("data:text/html;base64,PGI+")).toBeUndefined();
    expect(inlineImage(png(1, 1, [...chars("acTL"), 0, 0]))).toBeUndefined();
    expect(inlineImage(webpLossy(10, 10, "VP8X"))).toBeUndefined();
    expect(inlineImage(`${png(1, 1).replace(/=+$/, "")}${"A".repeat(8000)}`)).toBeUndefined();
    expect(inlineImage(` ${png(1, 1)}`)).toBeUndefined();
  });
});

describe("checkResolvedResource", () => {
  it("https without credentials is the default; an origin list bounds it", () => {
    expect(checkResolvedResource("https://cdn.example/a.png", "image")).toBe("https://cdn.example/a.png");
    expect(checkResolvedResource("https://cdn.example/a.mp4", "media")).toBe("https://cdn.example/a.mp4");
    expect(checkResolvedResource("https://cdn.example/a.png", "image", { origins: ["https://cdn.example"] })).toBe("https://cdn.example/a.png");
    expect(checkResolvedResource("https://cdn.example.evil.test/a.png", "image", { origins: ["https://cdn.example"] })).toBeUndefined();
    expect(checkResolvedResource("https://cdn.example:8443/a.png", "image", { origins: ["https://cdn.example"] })).toBeUndefined();
  });
  it("refuses credentials, other schemes, relative and protocol-relative paths, white space and control characters, and what is not a string", () => {
    for (const answer of ["https://user@cdn.example/a.png", "https://user:pw@cdn.example/a.png", "file:///etc/passwd", "javascript:alert(1)", "JaVaScRiPt:alert(1)", "ftp://cdn.example/a.png", "ws://cdn.example/a", "/a.png", "a.png", "//cdn.example/a.png", "https:cdn.example/a.png", "https://cdn.example/a b.png", "https://cdn.example/a.png\n", "\u0000https://cdn.example/a.png", "", 5, null, undefined, { url: "https://cdn.example/a.png" }]) {
      expect(checkResolvedResource(answer, "image"), String(answer)).toBeUndefined();
    }
  });
  it("http only for a development origin the host named", () => {
    expect(checkResolvedResource("http://localhost:5173/a.png", "image")).toBeUndefined();
    expect(checkResolvedResource("http://localhost:5173/a.png", "image", { httpOrigins: ["http://localhost:5173"] })).toBe("http://localhost:5173/a.png");
    expect(checkResolvedResource("http://localhost:5174/a.png", "image", { httpOrigins: ["http://localhost:5173"] })).toBeUndefined();
    expect(checkResolvedResource("http://user:pw@localhost:5173/a.png", "image", { httpOrigins: ["http://localhost:5173"] })).toBeUndefined();
  });
  it("blob only when the host says it minted it for this surface; inline only as a bounded picture for an image", () => {
    const mine = "blob:https://app.example/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed";
    expect(checkResolvedResource(mine, "image")).toBeUndefined();
    expect(checkResolvedResource(mine, "image", { ownsBlob: (url) => url === mine })).toBe(mine);
    expect(checkResolvedResource(`${mine}0`, "image", { ownsBlob: (url) => url === mine })).toBeUndefined();
    expect(checkResolvedResource(mine, "image", { ownsBlob: () => { throw new Error("x"); } })).toBeUndefined();
    expect(checkResolvedResource(png(4, 4), "image")).toBe(png(4, 4));
    expect(checkResolvedResource(png(4, 4), "media")).toBeUndefined();
    expect(checkResolvedResource("data:image/svg+xml;base64,PHN2Zy8+", "image")).toBeUndefined();
  });
});

describe("guestResourceUrl", () => {
  it("an absolute http(s) URL without credentials is asked about as written; everything else is not asked about", () => {
    expect(guestResourceUrl("https://a.example/x.png")).toBe("https://a.example/x.png");
    for (const text of ["https://user:pw@a.example/x.png", "x.png", "./x.png", "/x.png", "//a.example/x.png", "file:///x", "blob:https://a.example/1", "https://a.example\\@evil.example/x.png"]) expect(guestResourceUrl(text), text).toBeUndefined();
  });
  it("with a resourceBase a relative path is resolved against it and must stay under its directory; the page's own URL is never a base", () => {
    const policy = { resourceBase: "https://assets.example/app/v1/" };
    expect(guestResourceUrl("img/a.png", policy)).toBe("https://assets.example/app/v1/img/a.png");
    expect(guestResourceUrl("./img/../b.png", policy)).toBe("https://assets.example/app/v1/b.png");
    for (const text of ["../secret.png", "img/../../x.png", "/abs.png", "//evil.example/x.png", "javascript:alert(1)", "a b.png"]) expect(guestResourceUrl(text, policy), text).toBeUndefined();
    // A base that is not an allowed absolute URL is no base.
    for (const resourceBase of ["http://assets.example/app/", "/app/", "https://u:p@assets.example/app/", "file:///app/"]) expect(guestResourceUrl("a.png", { resourceBase }), resourceBase).toBeUndefined();
    expect(guestResourceUrl("a.png", { resourceBase: "http://localhost:5173/app/", httpOrigins: ["http://localhost:5173"] })).toBe("http://localhost:5173/app/a.png");
  });
});

describe("guest classes", () => {
  it("a class name is the surface's own unless the host published it", () => {
    expect(scopedClass("card", "gu-")).toBe("gu-c-card");
    expect(scopedClass("btn", "gu-", { btn: "host-button host-button--sm" })).toBe("host-button host-button--sm");
    // A published value that is not class names is not used; a name like an object member is not a hit.
    expect(scopedClass("btn", "gu-", { btn: "x{}" })).toBe("gu-c-btn");
    expect(scopedClass("constructor", "gu-", {})).toBe("gu-c-constructor");
  });
  it("the guest's selectors follow: compound, nested in :not(), in @media; an attribute selector on class and a string are left as written", () => {
    const of = (name: string) => scopedClass(name, "gu-", { btn: "host-button host-sm" });
    const css = scopeCss(`.card.big > .btn:not(.off), a[class~="card"] { color: red }\n@media (min-width: 1.5em) { .card::after { content: ".card" } }`, "gu-scope", "gu-", of).css;
    expect(css).toBe(`.gu-scope .gu-c-card.gu-c-big > .host-button.host-sm:not(.gu-c-off), .gu-scope a[class~="card"] { color: red }\n@media (min-width: 1.5em) { .gu-scope .gu-c-card::after { content: ".card" } }`);
  });
});
