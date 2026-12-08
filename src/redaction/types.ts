/** The text that replaces every credential value. */
export const REDACTION_MARKER = '<REDACTED>';

/** The forms of credential the redaction recognises. */
export type RedactionKind =
  /** `token=...`, `x-api-key=...` in a query string, OGC KVP request or form-encoded body (also URL-encoded) */
  | 'token-param'
  /** `"token": "..."`, `{ token: '...' }`, `token = '...'` in JSON, JS/TS objects, Cesium `queryParameters`, YAML */
  | 'token-field'
  /** an API key by name (`x-api-key`, `api_key`, `apikey`) as a header, JS object key, query parameter or field */
  | 'api-key'
  /** the credential of a `Bearer` scheme, in an `Authorization` header or on its own */
  | 'bearer'
  /** the credential of any other `Authorization` header scheme (`Basic ...`) */
  | 'authorization'
  /** a JSON Web Token found anywhere in the text */
  | 'jwt'
  /** the password of `scheme://user:password@host` */
  | 'userinfo'
  /** `curl -u user:password` */
  | 'basic-auth'
  /** a secret in a well known vendor format (`sk-...`, `ghp_...`, `AKIA...`, ...) */
  | 'known-secret';

export interface Redaction {
  kind: RedactionKind;
  count: number;
}

export interface RedactionResult {
  /** the input with every credential value replaced by {@link REDACTION_MARKER} */
  text: string;
  /** what was removed, by kind (kinds with no removals are omitted), sorted by kind */
  redactions: Redaction[];
  /**
   * Documented placeholders found where a credential belongs (`<TOKEN>`, `[TOKEN]`, `{token}`, `YOUR_TOKEN`, `xxx`, ...), exactly as
   * written, deduplicated, in order of first appearance. They are left untouched in `text`. Non-empty means the request carries a
   * placeholder instead of a real credential.
   */
  placeholderCredentials: string[];
}
