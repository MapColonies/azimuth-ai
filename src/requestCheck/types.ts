/**
 * Shared types of the request-check library (MAPCO-12498).
 * The library is pure: text in, structured results out. It performs no I/O and never calls an LLM.
 */

export type RequestShape = 'url' | 'curl' | 'json';

export interface QueryParam {
  /** Percent-decoded name. */
  name: string;
  /** Percent-decoded value ('+' is read as a space). */
  value: string;
}

export interface HeaderEntry {
  name: string;
  value: string;
}

export interface RequestBody {
  /** The body text as the API Consumer wrote it (after shell unquoting for curl). */
  raw: string;
  /** Value of the Content-Type header, when one was given. */
  contentType?: string;
  /** The parsed JSON value. Absent when the body is not valid JSON or comes from a file (`@file`). */
  json?: unknown;
  /** Why the body is not valid JSON. Set together with an absent `json`. */
  jsonError?: string;
  /** Set when the JSON only became parseable after tolerant repairs (comments, trailing commas, single quotes). */
  repairedJson?: unknown;
  /** The body is a reference to a local file (`curl -d @file`), so its content is unknown. */
  fromFile?: boolean;
}

export interface ParsedRequest {
  kind: 'request';
  shape: RequestShape;
  /** Upper-cased HTTP method. Absent for a raw URL or a bare JSON body that does not say one. */
  method?: string;
  /** True when the method was inferred (curl with a body implies POST) rather than written. */
  methodInferred?: boolean;
  /** The URL exactly as written (absolute, placeholder host or a bare path). Absent for a bare JSON body. */
  url?: string;
  /** Host (with port) or a `<PLACEHOLDER>` host. Absent for a bare path. */
  host?: string;
  /** Path starting with `/`, without query or fragment. Absent for a bare JSON body. */
  path?: string;
  query: QueryParam[];
  headers: HeaderEntry[];
  body?: RequestBody;
}

export type UnsupportedReason = 'xml_body' | 'fetch_snippet' | 'axios_snippet' | 'code_snippet';

export interface UnsupportedRequest {
  kind: 'unsupported';
  reason: UnsupportedReason;
  /** Plain English, suitable for the answer ("XML request bodies cannot be checked yet"). */
  message: string;
}

export interface NoRequest {
  kind: 'none';
}

export type ParseResult = ParsedRequest | UnsupportedRequest | NoRequest;

export type ProblemType =
  | 'unknown_parameter'
  | 'missing_required'
  | 'bad_type'
  | 'bad_enum'
  | 'bad_format'
  | 'bad_pattern'
  | 'out_of_range'
  | 'schema_mismatch'
  | 'unknown_path'
  | 'wrong_method'
  | 'invalid_json'
  | 'bad_content_type'
  /* MAPCO-12503: rules that do not need an OpenAPI spec */
  /** The message says the request failed with 401/403 (or "unauthorized", "forbidden"). */
  | 'auth_error_mentioned'
  /** The request sends no token although the docs say every request needs one. */
  | 'missing_credential'
  /** The token is a literal placeholder (`<TOKEN>`, `YOUR_TOKEN`), so nothing real was sent. */
  | 'placeholder_credential'
  /** The path belongs to one service and the host to another. */
  | 'wrong_host'
  /** The host is the docs site (github.io, the portal), which serves pages, not the API. */
  | 'docs_host_as_api'
  /** The docs write this host with https and the request uses http. */
  | 'insecure_scheme'
  /** The docs show the service under a deployment prefix (`/api/raster/v1`) and the request has none. */
  | 'missing_prefix'
  /** `SERVICE` names another OGC service than the endpoint serves. */
  | 'service_mismatch';

export type ProblemLocation = 'path' | 'query' | 'header' | 'body' | 'method' | 'url' | 'host' | 'message';

/** A Corpus page (and the section of it) an answer should cite for a problem. */
export interface SourceRef {
  /** Corpus route without baseUrl, e.g. `/docs/MapColonies/authentication`. */
  path: string;
  anchor?: string;
  title?: string;
  /** Why it is cited. */
  role: 'authentication' | 'ogc_parameters' | 'documented_example' | 'host';
}

export interface Problem {
  type: ProblemType;
  location: ProblemLocation;
  /** Parameter name, header name, or for body problems the JSON pointer of the field ('' is the whole body). */
  name: string;
  /** What the spec allows, human readable ("number", "one of: control, MGRS", "format uuid"). */
  expected: string;
  /** What the request had (the value, truncated, or its type). Empty when the thing is missing. */
  actual: string;
  /** One English sentence that names the thing, the operation and the fix. */
  message: string;
  /** The closest documented name or value when the problem looks like a typo. */
  didYouMean?: string;
  /** The docs page that explains the problem (set by the MAPCO-12503 rules: authentication page, OGC protocol page, host placeholder). */
  source?: SourceRef;
}

/* ---------- spec input ---------- */

/** One OpenAPI document as it appears in the Corpus (`openapi[]`). */
export interface SpecInput {
  /** Stable id from the Corpus, e.g. `elevation-openapi`. */
  id: string;
  /** The API page route without baseUrl, used to cite the spec. */
  path: string;
  title?: string;
  spec: Record<string, unknown>;
}

/** The slice of the Corpus the library reads (only to derive host placeholders). */
export interface CorpusLike {
  pages: {
    path: string;
    title?: string;
    sections: {
      headingPath?: string[];
      anchor?: string;
      blocks: ({ type: 'text'; text: string } | { type: 'code'; code: string; language?: string | null } | { type: string })[];
    }[];
  }[];
}

/* ---------- matching ---------- */

export type MatchResult =
  /** The path (or, for a bare body, the body signature) identifies exactly one spec. */
  | {
      status: 'matched';
      via: 'path' | 'body_signature';
      specId: string;
      /** The path template, e.g. `/replica/{replicaId}`. */
      template: string;
      /** Values captured by the template's `{params}`. */
      pathParams: Record<string, string>;
      /** Methods the spec defines for the template. */
      allowedMethods: string[];
      /** Set for `via: 'body_signature'`: the method whose body schema matched. */
      method?: string;
    }
  /** No template matches, but exactly one is a near miss (a typo). The check runs against it and reports `unknown_path`. */
  | { status: 'near_match'; specId: string; template: string; pathParams: Record<string, string>; allowedMethods: string[] }
  | { status: 'ambiguous'; specIds: string[] }
  | { status: 'none'; reason: 'no_path' | 'no_matching_path' | 'body_not_recognised' | 'host_of_another_service' };

/* ---------- suggestion ---------- */

export interface Suggestion {
  /** Same shape as the API Consumer's request. A raw URL with a body is suggested as curl, since a URL cannot carry a body. */
  shape: RequestShape;
  /** The corrected request as text, with `<TOKEN>` and the host placeholder. */
  text: string;
  /** The placeholder used for the host, and where it came from. */
  hostPlaceholder?: { value: string; source: 'config' | 'docs' | 'derived' };
  /** Human-readable list of what was changed, in order. */
  changes: string[];
  /** False for a suggestion that passed the OGC parameter check but was built from a documented example, not checked against an OpenAPI spec. Absent means checked. */
  checked?: boolean;
  /** The documented example a not-checked suggestion was built from. */
  basedOn?: SourceRef;
}

export type NoSuggestionReason = 'no_problems' | 'not_checked' | 'cannot_repair' | 'method_unknown' | 'failed_recheck' | 'no_example';

export type SuggestionOutcome =
  { suggestion: Suggestion; reason?: undefined } | { suggestion?: undefined; reason: NoSuggestionReason; explanation: string };

/* ---------- orchestration ---------- */

export type CheckStatus =
  /** Checked against exactly one spec. `problems` may be empty (the request is valid). */
  | 'checked'
  /** More than one spec matches: nothing was checked. */
  | 'ambiguous'
  /** Matches no spec: nothing was checked (separate rules apply). */
  | 'no_spec_match'
  /** An OGC key-value request (WMTS, WFS, CSW) was checked against the parameters the docs list (MAPCO-12503). No OpenAPI spec is involved. */
  | 'ogc_checked'
  /** The input is a request shape the MVP declines. */
  | 'unsupported'
  /** The message holds no request. */
  | 'no_request';

export interface CheckResult {
  status: CheckStatus;
  request?: ParsedRequest;
  unsupported?: UnsupportedRequest;
  match?: MatchResult;
  /** The spec the check ran against, for citation. */
  spec?: { id: string; title?: string; path: string };
  /** The operation the check ran against, e.g. `GET /lookup/coordinates`. */
  operation?: string;
  problems: Problem[];
  /** Notes about what could not be checked ("method not given", "body read from a file"). */
  notes: string[];
  suggestion?: Suggestion;
  /** Why there is no suggestion, when there are problems or the request could not be checked. */
  noSuggestion?: { reason: NoSuggestionReason; explanation: string };
  /** Pages to cite and to force into the answer's sources (authentication page, OGC protocol page, documented example), deduplicated. Set by the rules. */
  sources?: SourceRef[];
  /** Set for an OGC key-value request. */
  ogc?: { service: string; request?: string; version?: string; operation?: string };
  /** What the rules found in the message about authentication (MAPCO-12503). */
  auth?: AuthAnalysis;
}

export interface AuthAnalysis {
  /** 401/403/unauthorized/forbidden mentions in the message, in order of appearance. */
  mentions: { /** 401 or 403 */ status?: number; keyword: string }[];
  /** How the request supplies its token. `redacted` means a credential was there and was removed before the check. */
  tokenSupplied: 'query' | 'header' | 'none' | 'placeholder' | 'redacted' | 'no_request';
  /** The request is to a MapColonies service, so the docs require a token. */
  tokenRequired: boolean;
  /** A 403 is about permissions, not about how the token is sent: only the people who grant access can change it. */
  permissionIssue: boolean;
}

export interface RequestCheckOptions {
  /** Overrides per spec id of the host placeholder, e.g. `{ 'geocoding-openapi': '<GEOCODING_URL>' }`. */
  hostPlaceholders?: Record<string, string>;
  /** The Corpus (or a slice of it): the docs' own placeholders are derived from its code blocks. */
  corpus?: CorpusLike;
  /** Credential placeholder. Defaults to `<TOKEN>`. */
  tokenPlaceholder?: string;
  /** Placeholders found where a credential belongs, as reported by the redaction library (`placeholderCredentials`). The rules also detect them on their own. */
  placeholderCredentials?: string[];
  /** Host names (or suffixes with a leading dot) of the docs site, which serve pages and never the API. Defaults to `github.io` hosts. */
  docsHosts?: string[];
  /** Route of the authentication page. Defaults to the page of the Corpus that explains the `token` and `x-api-key`, else `/docs/MapColonies/authentication`. */
  authenticationPath?: string;
}
