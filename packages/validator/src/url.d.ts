/**
 * The one platform API the validator uses: the WHATWG URL parser (browsers, Node, Deno,
 * Bun have it as a global; it is not a DOM API). Declared here so the package typechecks
 * with `lib: ["ES2022"]` only.
 */
declare const URL: { new (url: string): { protocol: string } };
