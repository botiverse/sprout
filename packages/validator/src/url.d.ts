// The validator runs in a browser, in Node and (as data rules) is mirrored elsewhere: it
// uses the WHATWG URL class and atob of the platform and nothing else of the DOM.
declare class URL {
  constructor(url: string, base?: string);
  readonly protocol: string;
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  readonly pathname: string;
  readonly href: string;
}
declare function atob(data: string): string;
