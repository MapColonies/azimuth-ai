/**
 * Types of the OGC key-value parameter table (MAPCO-12503). The table itself (`ogcTable.ts`) is mined from the Corpus by `ogcMine.ts`.
 */

/** The OGC services whose key-value requests are checked. WCS is documented too but is not in the ticket's scope. */
export type OgcServiceName = 'WMTS' | 'WFS' | 'CSW';

/** How a value is read: `integer` is a whole number, `bbox` is `a1,b1,a2,b2[,crs]`. */
export type OgcParamKind = 'integer' | 'bbox';

/** Where the docs list a parameter: a parameter table, a key-value example, or an attribute of an XML example. */
export type OgcParamSource = 'table' | 'example' | 'xml_attribute';

export interface OgcParam {
  /** Name as the docs write it. Keys are matched case-insensitively (OGC). */
  name: string;
  /** The docs say it is required (parameter table), or every documented example of the operation has it. */
  required: boolean;
  /** Other names the docs give for it ("use typeName for WFS 1.1.0 and earlier"). */
  aliases?: string[];
  /** The values the docs allow ("one of ..."). Compared case-insensitively. */
  values?: string[];
  kind?: OgcParamKind;
  source: OgcParamSource;
}

export interface OgcOperation {
  /** Value of the `REQUEST` parameter, as the docs write it. */
  name: string;
  /** False when the docs say the MapColonies service does not provide it. */
  supported: boolean;
  /** Whether the docs give a GET key-value binding for it (CSW `Transaction` is POST/XML only). */
  kvp: boolean;
  /** Set when the docs restrict the operation to some versions. */
  versions?: string[];
  /** Parameters of this operation only (the service-wide `service`, `version` and `request` are in `common`). */
  params: OgcParam[];
  /**
   * Where the list of `params` comes from. Parameters outside the list are reported only for `table` and `example`;
   * `none` means the docs list no parameters for it, so none is held against the request.
   */
  listed: 'table' | 'example' | 'none';
  /** Heading of the docs section about the operation, for citing. */
  anchor?: string;
}

/** A key-value request written in the docs. */
export interface OgcExample {
  service: OgcServiceName;
  /** `REQUEST` value, as written. */
  request: string;
  /** Host as written: a placeholder (`<WFS_SERVICE_URL>`, `[YOUR_MAPPROXY_URL]`) or a real or example host. */
  host?: string;
  /** Path of the endpoint (`/wfs`, `/service`). */
  path: string;
  /** Parameters in document order, percent-decoded, without credentials. */
  params: { name: string; value: string }[];
  /** Corpus page, section anchor and heading path of the example. */
  page: string;
  anchor?: string;
  headingPath: string[];
}

export interface OgcServiceTable {
  service: OgcServiceName;
  /** Versions the docs name. */
  versions: string[];
  /** The service-wide parameters: `service`, `request` and `version`. */
  common: OgcParam[];
  operations: OgcOperation[];
  examples: OgcExample[];
  /** The page that describes the protocol, cited for parameter problems. */
  page: string;
}

export interface OgcTable {
  services: OgcServiceTable[];
}
