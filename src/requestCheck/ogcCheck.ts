import { CREDENTIAL_PARAM, isPlaceholder } from './ogcMine';
import { closestName } from './schemaUtils';
import type { OgcOperation, OgcParam, OgcServiceTable, OgcTable } from './ogcTypes';
import type { ParsedRequest, Problem, SourceRef } from './types';

/**
 * Checks an OGC key-value request (WMTS, WFS, CSW) against the parameters the docs list (MAPCO-12503).
 *
 * Keys are matched case-insensitively (OGC); `SERVICE` and `REQUEST` values too. A value that the docs themselves write in an example (`count=N`) or write as
 * a placeholder (`<WFS_SERVICE_VERSION>`) is never held against the request. Parameters the docs do not list are reported only for operations whose parameters
 * the docs do list (`listed` is `table` or `example`).
 */

interface OgcFinding {
  service: OgcServiceTable;
  /** The operation the request names, when it is one the docs list and provide. */
  operation?: OgcOperation;
  problems: Problem[];
  notes: string[];
  /** The `REQUEST` value as sent. */
  requestName?: string;
  version?: string;
  sources: SourceRef[];
}

/** Other OGC services: a request for one of them is not ours to check, and not a mismatch of a typo. */
const OTHER_OGC_SERVICES = new Set(['WMS', 'WCS', 'WPS', 'SOS', 'WCTS', 'WCS-T']);
const NUMBER = /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const TRUNCATE_AFTER = 40;
const ELLIPSIS_LENGTH = 3;
const BBOX_COORDINATES = 4;
const BBOX_WITH_CRS = 5;

function truncate(text: string): string {
  return text.length > TRUNCATE_AFTER ? `${text.slice(0, TRUNCATE_AFTER - ELLIPSIS_LENGTH)}...` : text;
}

function lower(text: string): string {
  return text.toLowerCase();
}

function namesOf(param: OgcParam): string[] {
  return [param.name, ...(param.aliases ?? [])];
}

function matches(param: OgcParam, name: string): boolean {
  return namesOf(param).some((candidate) => lower(candidate) === lower(name));
}

/** The docs list no type for TileMatrix, TileRow and TileCol, but every example writes a whole number: that is the type. */
function writtenAsWholeNumber(documented: Set<string>): boolean {
  const written = [...documented].filter((value) => !isPlaceholder(value));
  return written.length > 0 && written.every((value) => /^\d+$/.test(value));
}

function checkValue(param: OgcParam, label: string, value: string, documented: Set<string>, where: string): Problem | undefined {
  if (isPlaceholder(value) || documented.has(lower(value))) {
    return undefined;
  }
  if (param.values !== undefined && param.values.length > 0 && !param.values.some((allowed) => lower(allowed) === lower(value))) {
    // a typo of a word is worth naming, a version number one digit off is not
    const didYouMean = /[a-z]/i.test(value) ? closestName(value, param.values) : undefined;
    return {
      type: 'bad_enum',
      location: 'query',
      name: label,
      expected: `one of: ${param.values.join(', ')}`,
      actual: truncate(value),
      message: `\`${label}=${truncate(value)}\` is not a value the docs list for ${where}; the allowed values are ${param.values.join(', ')}.${didYouMean !== undefined ? ` Did you mean \`${didYouMean}\`?` : ''}`,
      ...(didYouMean !== undefined ? { didYouMean } : {}),
    };
  }
  if ((param.kind === 'integer' || writtenAsWholeNumber(documented)) && !/^\d+$/.test(value.trim())) {
    return {
      type: 'bad_type',
      location: 'query',
      name: label,
      expected: 'a whole number',
      actual: truncate(value),
      message: `\`${label}\` of ${where} is a whole number, but the request has \`${truncate(value)}\`.`,
    };
  }
  if (param.kind === 'bbox') {
    const parts = value.split(',').map((part) => part.trim());
    const coordinates = parts.slice(0, BBOX_COORDINATES);
    if (parts.length < BBOX_COORDINATES || parts.length > BBOX_WITH_CRS || !coordinates.every((part) => NUMBER.test(part))) {
      return {
        type: 'bad_format',
        location: 'query',
        name: label,
        expected: 'four coordinates, optionally followed by the CRS: bbox=a1,b1,a2,b2[,crs]',
        actual: truncate(value),
        message: `\`${label}\` of ${where} is four comma-separated coordinates, optionally followed by the CRS (\`bbox=a1,b1,a2,b2,crs\`), but the request has \`${truncate(value)}\`.`,
      };
    }
  }
  return undefined;
}

/** Values the docs write for a parameter in any example of the service (`count=N`, `typeNames=namespace:featuretype`). */
function documentedValues(service: OgcServiceTable, param: OgcParam): Set<string> {
  const values = new Set<string>();
  for (const example of service.examples) {
    for (const { name, value } of example.params) {
      if (matches(param, name)) {
        values.add(lower(value));
      }
    }
  }
  return values;
}

/** The problem with one parameter value, if any (the check of a single value, for building suggestions). */
function checkParamValue(service: OgcServiceTable, param: OgcParam, label: string, value: string, where: string): Problem | undefined {
  return checkValue(param, label, value, documentedValues(service, param), where);
}

function checkOgcRequest(request: ParsedRequest, table: OgcTable): OgcFinding | undefined {
  if (request.method !== undefined && !['GET', 'HEAD'].includes(request.method)) {
    return undefined;
  }
  const query = request.query.filter((param) => !CREDENTIAL_PARAM.test(param.name));
  const find = (name: string): { name: string; value: string } | undefined => query.find((param) => lower(param.name) === name);
  const serviceParam = find('service');
  const requestParam = find('request');
  const lastSegment = lower(
    (request.path ?? '')
      .split('/')
      .filter((segment) => segment.length > 0)
      .pop() ?? ''
  );
  const pathService = table.services.find((candidate) => lower(candidate.service) === lastSegment);

  const problems: Problem[] = [];
  const notes: string[] = [];
  const sourceOf = (service: OgcServiceTable, operation?: OgcOperation): SourceRef => ({
    path: service.page,
    ...(operation?.anchor !== undefined ? { anchor: operation.anchor } : {}),
    role: 'ogc_parameters',
  });

  /** SERVICE and the endpoint disagree: the endpoint's service is the one meant; the operation is read from it so a corrected request can still be built. */
  const mismatch = (pathService: OgcServiceTable): OgcFinding => {
    const operation =
      requestParam !== undefined ? pathService.operations.find((candidate) => lower(candidate.name) === lower(requestParam.value)) : undefined;
    return {
      service: pathService,
      ...(operation !== undefined ? { operation } : {}),
      problems,
      notes: ['The rest of the request was not checked because SERVICE and the endpoint disagree.'],
      ...(requestParam !== undefined ? { requestName: requestParam.value } : {}),
      sources: [sourceOf(pathService, operation)],
    };
  };

  /* which service is asked for */
  let service: OgcServiceTable | undefined;
  if (serviceParam !== undefined) {
    const value = serviceParam.value.trim().toUpperCase();
    service = table.services.find((candidate) => candidate.service === value);
    if (service === undefined) {
      if (pathService === undefined && OTHER_OGC_SERVICES.has(value)) {
        return undefined;
      }
      const names = table.services.map((candidate) => candidate.service);
      // the endpoint says which service was meant when it is one of the candidates
      const didYouMean =
        pathService !== undefined && closestName(value, [pathService.service]) !== undefined ? pathService.service : closestName(value, names);
      service = pathService ?? table.services.find((candidate) => candidate.service === didYouMean);
      if (service === undefined) {
        return undefined;
      }
      if (OTHER_OGC_SERVICES.has(value) && pathService !== undefined) {
        problems.push({
          type: 'service_mismatch',
          location: 'query',
          name: serviceParam.name,
          expected: `service=${pathService.service}`,
          actual: truncate(serviceParam.value),
          message: `The endpoint \`/${lastSegment}\` serves ${pathService.service}, but \`${serviceParam.name}=${truncate(serviceParam.value)}\` asks for another service.`,
          source: sourceOf(pathService),
        });
        return mismatch(pathService);
      }
      problems.push({
        type: 'bad_enum',
        location: 'query',
        name: serviceParam.name,
        expected: `one of: ${names.join(', ')}`,
        actual: truncate(serviceParam.value),
        message: `\`${serviceParam.name}=${truncate(serviceParam.value)}\` is not a service the docs list; the key-value services are ${names.join(', ')}.${didYouMean !== undefined ? ` Did you mean \`${didYouMean}\`?` : ''}`,
        ...(didYouMean !== undefined ? { didYouMean } : {}),
        source: sourceOf(service),
      });
    } else if (pathService !== undefined && pathService !== service) {
      problems.push({
        type: 'service_mismatch',
        location: 'query',
        name: serviceParam.name,
        expected: `service=${pathService.service}`,
        actual: truncate(serviceParam.value),
        message: `The endpoint \`/${lastSegment}\` serves ${pathService.service}, but \`${serviceParam.name}=${truncate(serviceParam.value)}\` asks for ${service.service}.`,
        source: sourceOf(pathService),
      });
      return mismatch(pathService);
    }
  } else if (pathService !== undefined) {
    service = pathService;
  } else {
    return undefined;
  }

  /* operation */
  const ops = service.operations;
  const provided = ops.filter((candidate) => candidate.supported && candidate.kvp).map((candidate) => candidate.name);
  const sources = [sourceOf(service)];
  const label = (name: string): string => `${service.service} ${name}`;
  const serviceParamDef = service.common.find((param) => lower(param.name) === 'service');
  if (serviceParam === undefined) {
    problems.push({
      type: 'missing_required',
      location: 'query',
      name: 'service',
      expected: `service=${serviceParamDef?.values?.[0] ?? service.service}`,
      actual: '',
      message: `The ${service.service} request is missing the required parameter \`service\` (\`service=${service.service}\`).`,
      source: sourceOf(service),
    });
  } else if (problems.length === 0 && serviceParamDef !== undefined) {
    const wrong = checkValue(serviceParamDef, serviceParam.name, serviceParam.value, new Set(), service.service);
    if (wrong !== undefined) {
      problems.push({ ...wrong, source: sourceOf(service) });
    }
  }

  let operation: OgcOperation | undefined;
  let skipOperationChecks = false;
  if (requestParam === undefined) {
    problems.push({
      type: 'missing_required',
      location: 'query',
      name: 'request',
      expected: `request=<one of: ${provided.join(', ')}>`,
      actual: '',
      message: `The ${service.service} request is missing the required parameter \`request\`, which names the operation (${provided.join(', ')}).`,
      source: sourceOf(service),
    });
    skipOperationChecks = true;
  } else {
    operation = ops.find((candidate) => lower(candidate.name) === lower(requestParam.value));
    if (operation === undefined) {
      const didYouMean = closestName(
        requestParam.value,
        ops.map((candidate) => candidate.name)
      );
      problems.push({
        type: 'bad_enum',
        location: 'query',
        name: requestParam.name,
        expected: `one of: ${provided.join(', ')}`,
        actual: truncate(requestParam.value),
        message: `\`${requestParam.name}=${truncate(requestParam.value)}\` is not a ${service.service} operation the docs list; the operations are ${provided.join(', ')}.${didYouMean !== undefined ? ` Did you mean \`${didYouMean}\`?` : ''}`,
        ...(didYouMean !== undefined ? { didYouMean } : {}),
        source: sourceOf(service),
      });
      skipOperationChecks = true;
    } else if (!operation.supported) {
      problems.push({
        type: 'bad_enum',
        location: 'query',
        name: requestParam.name,
        expected: `one of: ${provided.join(', ')}`,
        actual: operation.name,
        message: `${label(operation.name)} is not provided by the MapColonies ${service.service} services (the docs say the other operations are invalid); they provide ${provided.join(', ')}.`,
        source: sourceOf(service, operation),
      });
      skipOperationChecks = true;
    } else if (!operation.kvp) {
      problems.push({
        type: 'wrong_method',
        location: 'method',
        name: operation.name,
        expected: 'POST with an XML body',
        actual: 'GET with key-value parameters',
        message: `${label(operation.name)} is available only as a POST with an XML body (or SOAP), not as key-value parameters in a URL.`,
        source: sourceOf(service, operation),
      });
      skipOperationChecks = true;
    }
  }
  if (operation !== undefined) {
    sources[0] = sourceOf(service, operation);
  }

  /* version */
  const versionParam = find('version');
  const versionDef = service.common.find((param) => lower(param.name) === 'version');
  if (versionParam !== undefined && versionDef !== undefined) {
    const allowed = operation?.versions ?? versionDef.values;
    const wrong = checkValue(
      { ...versionDef, ...(allowed !== undefined ? { values: allowed } : {}) },
      versionParam.name,
      versionParam.value,
      new Set(),
      `${service.service} (\`version\`)`
    );
    if (wrong !== undefined) {
      problems.push({ ...wrong, source: sourceOf(service, operation) });
    }
  }

  /* parameters of the operation */
  if (!skipOperationChecks && operation !== undefined) {
    const own = operation.params;
    const defined = [...service.common, ...own];
    const where = label(operation.name);
    const seen = new Map<string, string>();
    for (const param of query) {
      const name = lower(param.name);
      if (['service', 'request', 'version'].includes(name)) {
        continue;
      }
      const def = defined.find((candidate) => matches(candidate, param.name));
      if (def === undefined) {
        if (operation.listed !== 'none') {
          const didYouMean = closestName(param.name, defined.flatMap(namesOf));
          problems.push({
            type: 'unknown_parameter',
            location: 'query',
            name: param.name,
            expected: `one of: ${[...service.common, ...own].map((candidate) => candidate.name).join(', ')}`,
            actual: truncate(param.value),
            message: `\`${param.name}\` is not one of the parameters the docs list for ${where}.${didYouMean !== undefined ? ` Did you mean \`${didYouMean}\`?` : ''}`,
            ...(didYouMean !== undefined ? { didYouMean } : {}),
            source: sourceOf(service, operation),
          });
        }
        continue;
      }
      const previous = seen.get(lower(def.name));
      if (previous !== undefined) {
        notes.push(
          `\`${param.name}\` is given twice (also as \`${previous}\`); parameter names are case-insensitive, so the service may read either.`
        );
      }
      seen.set(lower(def.name), param.name);
      const wrong = checkValue(def, param.name, param.value, documentedValues(service, def), where);
      if (wrong !== undefined) {
        problems.push({ ...wrong, source: sourceOf(service, operation) });
      }
    }
    // required parameters: the operation's own, and the service-wide ones (an operation can require one the service as a whole does not, WMTS `version` of GetTile)
    const required = new Map<string, OgcParam>();
    for (const def of defined.filter((candidate) => candidate.required)) {
      required.set(lower(def.name), def);
    }
    for (const def of required.values()) {
      if (query.some((param) => matches(def, param.name)) || ['service', 'request'].includes(lower(def.name))) {
        continue; // service and request are reported above
      }
      const viaTable = def.source === 'table';
      problems.push({
        type: 'missing_required',
        location: 'query',
        name: def.name,
        expected: def.values !== undefined && def.values.length > 0 ? `${def.name}=<one of: ${def.values.join(', ')}>` : def.name,
        actual: '',
        message: `${where} is missing the required parameter \`${def.name}\`${
          viaTable ? ' (the docs mark it as required)' : ` (every documented ${where} example has it)`
        }.${def.aliases !== undefined && def.aliases.length > 0 ? ` Older versions call it \`${def.aliases.join('`, `')}\`.` : ''}`,
        source: sourceOf(service, operation),
      });
    }
    if (operation.listed === 'none') {
      notes.push(`The docs list no parameters for ${where}, so only \`service\`, \`version\` and \`request\` were checked.`);
    }
  }

  return {
    service,
    ...(operation !== undefined ? { operation } : {}),
    problems,
    notes,
    ...(requestParam !== undefined ? { requestName: requestParam.value } : {}),
    ...(versionParam !== undefined ? { version: versionParam.value } : {}),
    sources,
  };
}

export { checkOgcRequest, checkParamValue };
export type { OgcFinding };
