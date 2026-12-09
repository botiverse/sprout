/**
 * @sprout/compiler Single Source of Truth Constants.
 */

export const DECLARATION_EXPORT_NAME = {
  SHARED: "shared",
  WAKE: "wake",
  CATALOG_VERSION: "catalogVersion",
  FALLBACK_TEMPLATE: "fallbackTemplate",
} as const;

export const EMIT_RUNTIME_SYMBOL = {
  CREATE_ELEMENT: "__h",
  FRAGMENT: "__F",
  CELL: "__c",
  TAG_FN: "__f",
  REQUIRE: "require",
  EXPORTS_DEFAULT: "exports.default",
} as const;

export const IMPORT_KIND = {
  STATIC: "static",
  REEXPORT: "reexport",
  DYNAMIC: "dynamic",
} as const;

export const EXTRACT_DIAG_CODE = {
  SOURCE_TOO_LARGE: "SOURCE_TOO_LARGE",
  NON_STATIC_DECLARATION: "NON_STATIC_DECLARATION",
  DUPLICATE_EXPORT: "DUPLICATE_EXPORT",
  INVALID_CATALOG_VERSION: "INVALID_CATALOG_VERSION",
  INVALID_FALLBACK_TEMPLATE: "INVALID_FALLBACK_TEMPLATE",
  DECLARATION_AFTER_CODE: "DECLARATION_AFTER_CODE",
} as const;

export const EXTRACT_LIMITS = {
  MAX_SOURCE_BYTES: 512_000,
  MAX_LITERAL_DEPTH: 12,
  MAX_LITERAL_NODES: 2_000,
  MAX_FALLBACK_TEMPLATE_CODE_POINTS: 4_000,
  MAX_HEADER_TYPE_DEPTH: 16,
} as const;
