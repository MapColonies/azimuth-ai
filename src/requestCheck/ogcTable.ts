/**
 * Fallback OGC key-value parameter table for WMTS, WFS and CSW. GENERATED, do not edit by hand.
 *
 * The engine mines the table from each Corpus version it loads and uses this one only when that fails or the mined table lacks what the OGC
 * standards require (`mineOgcTableOrFallback` in `ogcMine.ts`, which logs a warning).
 *
 * Mined by `mineOgcTable` from the Corpus (version 490cf1961e64eb761440b6a7a21e99fac88a0a67aa9d18b713f64e9d82ee1c99) slice of the pages
 * `/docs/ogc/protocols/ogc-wfs`, `/docs/ogc/protocols/ogc-wmts`, `/docs/ogc/protocols/ogc-csw/ogc-csw` (operation and parameter tables),
 * the key-value requests written in code blocks of the Raster map service, Layer parts, Vector query and CSW example pages, and the sentences that say
 * the MapColonies WFS and WMTS services are read-only (`tests/unit/requestCheck/fixtures/rules-corpus-slice.json`). To regenerate from the slice run
 * `UPDATE_OGC_TABLE=1 npx vitest run --project unit tests/unit/requestCheck/ogcTable.spec.ts` and then `npx prettier --write src/requestCheck/ogcTable.ts`.
 *
 * Provenance of each entry: `source: 'table'` is a parameter table, `'example'` a key-value example (a parameter is required when every example of the operation
 * has it), `listed` says which of the two an operation's parameters come from. `kind` is read from the parameter's description.
 */
import type { OgcTable } from './ogcTypes';

const OGC_TABLE: OgcTable = {
  services: [
    {
      service: 'WMTS',
      versions: ['1.0.0'],
      common: [
        {
          name: 'service',
          required: true,
          values: ['WMTS'],
          source: 'example',
        },
        {
          name: 'version',
          required: false,
          values: ['1.0.0'],
          source: 'example',
        },
        {
          name: 'request',
          required: true,
          source: 'example',
        },
      ],
      operations: [
        {
          name: 'GetCapabilities',
          supported: true,
          kvp: true,
          params: [],
          listed: 'example',
        },
        {
          name: 'GetTile',
          supported: true,
          kvp: true,
          params: [
            {
              name: 'Layer',
              required: true,
              source: 'example',
            },
            {
              name: 'Style',
              required: true,
              source: 'example',
            },
            {
              name: 'Format',
              required: true,
              source: 'example',
            },
            {
              name: 'TileMatrixSet',
              required: true,
              source: 'example',
            },
            {
              name: 'TileMatrix',
              required: true,
              source: 'example',
            },
            {
              name: 'TileRow',
              required: true,
              source: 'example',
            },
            {
              name: 'TileCol',
              required: true,
              source: 'example',
            },
            {
              name: 'version',
              required: true,
              source: 'example',
            },
          ],
          listed: 'example',
        },
        {
          name: 'GetFeatureInfo',
          supported: false,
          kvp: true,
          params: [],
          listed: 'none',
        },
      ],
      examples: [
        {
          service: 'WMTS',
          request: 'GetCapabilities',
          host: '[YOUR_MAPPROXY_URL]',
          path: '/service',
          params: [
            {
              name: 'REQUEST',
              value: 'GetCapabilities',
            },
            {
              name: 'SERVICE',
              value: 'WMTS',
            },
          ],
          page: '/docs/MapColonies/Raster/Guides/raster-export-guide',
          anchor: 'query-catalog-service-step-1',
          headingPath: ['Query Catalog Service (Step 1)'],
        },
        {
          service: 'WMTS',
          request: 'GetCapabilities',
          host: '[YOUR_MAPPROXY_URL]',
          path: '/service',
          params: [
            {
              name: 'REQUEST',
              value: 'GetCapabilities',
            },
            {
              name: 'SERVICE',
              value: 'WMTS',
            },
          ],
          page: '/docs/MapColonies/Raster/Guides/raster-getting-started',
          anchor: 'step-1',
          headingPath: ['Query Catalog Service (Step 1)'],
        },
        {
          service: 'WMTS',
          request: 'GetCapabilities',
          host: '[RASTER_SERVING_SERVICE_URL]',
          path: '/service',
          params: [
            {
              name: 'REQUEST',
              value: 'GetCapabilities',
            },
            {
              name: 'SERVICE',
              value: 'WMTS',
            },
          ],
          page: '/docs/MapColonies/Raster/Guides/raster-getting-started',
          anchor: 'step-3',
          headingPath: ['Get layer URI (Step 3)'],
        },
        {
          service: 'WMTS',
          request: 'GetCapabilities',
          host: '[RASTER_SERVING_SERVICE_URL]',
          path: '/service',
          params: [
            {
              name: 'REQUEST',
              value: 'GetCapabilities',
            },
            {
              name: 'SERVICE',
              value: 'WMTS',
            },
          ],
          page: '/docs/MapColonies/Raster/Guides/raster-getting-started',
          anchor: 'step-4',
          headingPath: ['Get Layer Capabilities (Step 4)'],
        },
        {
          service: 'WMTS',
          request: 'GetCapabilities',
          host: 'https://ows.terrestris.de',
          path: '/osm/service',
          params: [
            {
              name: 'REQUEST',
              value: 'GetCapabilities',
            },
            {
              name: 'SERVICE',
              value: 'WMTS',
            },
          ],
          page: '/docs/MapColonies/Raster/services/map-service',
          anchor: 'getcapabilities',
          headingPath: ['Map Service 🗺️', 'GetCapabilities'],
        },
        {
          service: 'WMTS',
          request: 'GetTile',
          host: 'http://cite.deegree.org',
          path: '/deegree-webservices-3.4-RC3/services/wmts100',
          params: [
            {
              name: 'service',
              value: 'WMTS',
            },
            {
              name: 'request',
              value: 'GetTile',
            },
            {
              name: 'version',
              value: '1.0.0',
            },
            {
              name: 'Layer',
              value: 'cite',
            },
            {
              name: 'Style',
              value: 'default',
            },
            {
              name: 'Format',
              value: 'image/png',
            },
            {
              name: 'TileMatrixSet',
              value: 'InspireCrs84Quad',
            },
            {
              name: 'TileMatrix',
              value: '17',
            },
            {
              name: 'TileRow',
              value: '4',
            },
            {
              name: 'TileCol',
              value: '4',
            },
          ],
          page: '/docs/MapColonies/Raster/services/map-service',
          anchor: 'gettile',
          headingPath: ['Map Service 🗺️', 'GetTile'],
        },
      ],
      page: '/docs/ogc/protocols/ogc-wmts',
    },
    {
      service: 'WFS',
      versions: ['1.0.0', '1.1.0', '2.0.0'],
      common: [
        {
          name: 'service',
          required: true,
          values: ['wfs'],
          source: 'table',
        },
        {
          name: 'version',
          required: true,
          values: ['1.0.0', '1.1.0', '2.0.0'],
          source: 'table',
        },
        {
          name: 'request',
          required: true,
          source: 'table',
        },
      ],
      operations: [
        {
          name: 'GetCapabilities',
          supported: true,
          kvp: true,
          params: [],
          listed: 'example',
        },
        {
          name: 'DescribeFeatureType',
          supported: true,
          kvp: true,
          params: [
            {
              name: 'typeNames',
              required: false,
              aliases: ['typeName'],
              source: 'table',
            },
            {
              name: 'exceptions',
              required: false,
              values: ['text/xml', 'application/json', 'text/javascript'],
              source: 'table',
            },
            {
              name: 'outputFormat',
              required: false,
              source: 'table',
            },
          ],
          listed: 'table',
          anchor: 'describefeaturetype',
        },
        {
          name: 'GetFeature',
          supported: true,
          kvp: true,
          params: [
            {
              name: 'typeNames',
              required: true,
              aliases: ['typeName'],
              source: 'table',
            },
            {
              name: 'exceptions',
              required: false,
              values: ['text/xml', 'application/json', 'text/javascript'],
              source: 'table',
            },
            {
              name: 'outputFormat',
              required: false,
              values: ['gml2', 'gml3', 'shapefile', 'application/json', 'text/javascript', 'csv'],
              source: 'table',
            },
            {
              name: 'featureId',
              required: false,
              source: 'table',
            },
            {
              name: 'count',
              required: false,
              aliases: ['maxFeatures'],
              kind: 'integer',
              source: 'table',
            },
            {
              name: 'startIndex',
              required: false,
              kind: 'integer',
              source: 'table',
            },
            {
              name: 'sortBy',
              required: false,
              source: 'table',
            },
            {
              name: 'propertyName',
              required: false,
              source: 'table',
            },
            {
              name: 'bbox',
              required: false,
              kind: 'bbox',
              source: 'table',
            },
            {
              name: 'srsName',
              required: false,
              source: 'table',
            },
            {
              name: 'resultType',
              required: false,
              values: ['results', 'hits'],
              source: 'table',
            },
            {
              name: 'FILTER',
              required: false,
              source: 'example',
            },
          ],
          listed: 'table',
          anchor: 'getfeature',
        },
        {
          name: 'LockFeature',
          supported: false,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'Transaction',
          supported: false,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'GetPropertyValue',
          supported: false,
          kvp: true,
          versions: ['2.0.0'],
          params: [],
          listed: 'none',
        },
        {
          name: 'GetFeatureWithLock',
          supported: false,
          kvp: true,
          versions: ['2.0.0'],
          params: [],
          listed: 'none',
        },
        {
          name: 'CreateStoredQuery',
          supported: false,
          kvp: true,
          versions: ['2.0.0'],
          params: [],
          listed: 'none',
        },
        {
          name: 'DropStoredQuery',
          supported: false,
          kvp: true,
          versions: ['2.0.0'],
          params: [],
          listed: 'none',
        },
        {
          name: 'ListStoredQueries',
          supported: false,
          kvp: true,
          versions: ['2.0.0'],
          params: [],
          listed: 'none',
        },
        {
          name: 'DescribeStoredQueries',
          supported: false,
          kvp: true,
          versions: ['2.0.0'],
          params: [],
          listed: 'none',
        },
        {
          name: 'GetGMLObject',
          supported: false,
          kvp: true,
          versions: ['1.1.0'],
          params: [],
          listed: 'none',
        },
      ],
      examples: [
        {
          service: 'WFS',
          request: 'GetCapabilities',
          host: '<LAYER_PARTS_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '2.0.0',
            },
            {
              name: 'request',
              value: 'GetCapabilities',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'list-wfs-capabilities-and-find-available-featurestypes',
          headingPath: ['Layer Parts Service 🧩', 'GetCapabilities', 'List WFS capabilities and find available FeaturesTypes'],
        },
        {
          service: 'WFS',
          request: 'DescribeFeatureType',
          host: '<LAYER_PARTS_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '2.0.0',
            },
            {
              name: 'request',
              value: 'DescribeFeatureType',
            },
            {
              name: 'typeName',
              value: 'ORTHOPHOTO_BEST-OrthophotoBest',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'explore-featuretype-orthophoto_best-orthophotobest-layer',
          headingPath: ['Layer Parts Service 🧩', 'DescribeFeatureType', "Explore featureType 'ORTHOPHOTO_BEST-OrthophotoBest' layer"],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<LAYER_PARTS_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '2.0.0',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'count',
              value: '2',
            },
            {
              name: 'typeName',
              value: 'ORTHOPHOTO_BEST-OrthophotoBest',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'limit-response-feature-count',
          headingPath: ['Layer Parts Service 🧩', 'GetFeature', 'Limit response feature count'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: 'https://layer-parts.mapcolonies.net',
          path: '/api/raster/v1/wfs',
          params: [
            {
              name: 'FILTER',
              value:
                '(<fes:Filter xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2"><fes:PropertyIsEqualTo matchAction="Any" matchCase="true"><fes:ValueReference>productId</fes:ValueReference><fes:Literal>ORTHOPHOTO_BEST</fes:Literal></fes:PropertyIsEqualTo></fes:Filter>)',
            },
            {
              name: 'REQUEST',
              value: 'GetFeature',
            },
            {
              name: 'RESULTTYPE',
              value: 'RESULTS',
            },
            {
              name: 'OUTPUTFORMAT',
              value: 'application/json',
            },
            {
              name: 'VERSION',
              value: '2.0.0',
            },
            {
              name: 'TYPENAMES',
              value: '(layer_parts:ORTHOPHOTO_BEST-OrthophotoBest)',
            },
            {
              name: 'SERVICE',
              value: 'WFS',
            },
            {
              name: 'COUNT',
              value: '3',
            },
            {
              name: 'STARTINDEX',
              value: '0',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'pagination',
          headingPath: ['Layer Parts Service 🧩', 'GetFeature', 'Pagination'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<LAYER_PARTS_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '2.0.0',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'ORTHOPHOTO_BEST-OrthophotoBest',
            },
            {
              name: 'sortBy',
              value: 'productVersion',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'sorting',
          headingPath: ['Layer Parts Service 🧩', 'GetFeature', 'Sorting'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<LAYER_PARTS_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '2.0.0',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'ORTHOPHOTO_BEST-OrthophotoBest',
            },
            {
              name: 'resultType',
              value: 'hits',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'get-feature-count',
          headingPath: ['Layer Parts Service 🧩', 'GetFeature', 'Get feature count'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: 'https://layer-parts-int',
          path: '/api/raster/v1/wfs',
          params: [
            {
              name: 'RESULTTYPE',
              value: 'results',
            },
            {
              name: 'REQUEST',
              value: 'GetFeature',
            },
            {
              name: 'OUTPUTFORMAT',
              value: 'application/json',
            },
            {
              name: 'VERSION',
              value: '2.0.0',
            },
            {
              name: 'TYPENAMES',
              value: 'ORTHOPHOTO_BEST-OrthophotoBest',
            },
            {
              name: 'SERVICE',
              value: 'wfs',
            },
            {
              name: 'STARTINDEX',
              value: '0',
            },
          ],
          page: '/docs/MapColonies/Raster/services/LayerParts/layer-parts',
          anchor: 'get-feature-count',
          headingPath: ['Layer Parts Service 🧩', 'GetFeature', 'Get feature count'],
        },
        {
          service: 'WFS',
          request: 'DescribeFeatureType',
          host: '<VECTOR_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'DescribeFeatureType',
            },
            {
              name: 'typeName',
              value: 'buildings',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/vector/Services/query',
          anchor: 'example',
          headingPath: ['Query Service 🔎', 'Example'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<VECTOR_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'buildings',
            },
            {
              name: 'featureId',
              value: '<ENTITY_ID>',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/vector/Services/query',
          anchor: 'example',
          headingPath: ['Query Service 🔎', 'Example'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<VECTOR_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'buildings',
            },
            {
              name: 'count',
              value: '2',
            },
            {
              name: 'sortBy',
              value: 'relative_feature_height D',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/vector/Services/query',
          anchor: 'example',
          headingPath: ['Query Service 🔎', 'Example'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<VECTOR_QUERY_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'buildings',
            },
            {
              name: 'bbox',
              value: '31.995,34.718,32.046,34.787,urn:ogc:def:crs:EPSG::4326',
            },
            {
              name: 'srsName',
              value: 'urn:ogc:def:crs:EPSG::4326',
            },
            {
              name: 'count',
              value: '2',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/MapColonies/vector/Services/query',
          anchor: 'example',
          headingPath: ['Query Service 🔎', 'Example'],
        },
        {
          service: 'WFS',
          request: 'GetCapabilities',
          host: '<WFS_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetCapabilities',
            },
          ],
          page: '/docs/ogc/protocols/ogc-wfs',
          anchor: 'getcapabilities',
          headingPath: ['GetCapabilities'],
        },
        {
          service: 'WFS',
          request: 'DescribeFeatureType',
          host: '<WFS_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'DescribeFeatureType',
            },
          ],
          page: '/docs/ogc/protocols/ogc-wfs',
          anchor: 'describefeaturetype',
          headingPath: ['DescribeFeatureType'],
        },
        {
          service: 'WFS',
          request: 'DescribeFeatureType',
          host: '<WFS_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'DescribeFeatureType',
            },
            {
              name: 'typeNames',
              value: 'namespace:featuretype',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
          ],
          page: '/docs/ogc/protocols/ogc-wfs',
          anchor: 'describefeaturetype',
          headingPath: ['DescribeFeatureType'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<WFS_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'namespace:featuretype',
            },
            {
              name: 'outputFormat',
              value: 'application/json',
            },
            {
              name: 'count',
              value: 'N',
            },
            {
              name: 'sortBy',
              value: 'attributeA',
            },
          ],
          page: '/docs/ogc/protocols/ogc-wfs',
          anchor: 'getfeature',
          headingPath: ['GetFeature'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<WFS_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'namespace:featuretype',
            },
            {
              name: 'bbox',
              value: '51.607317,5.106151,51.629884,5.228022,urn:ogc:def:crs:EPSG::4326',
            },
            {
              name: 'srsName',
              value: 'urn:ogc:def:crs:EPSG::4326',
            },
          ],
          page: '/docs/ogc/protocols/ogc-wfs',
          anchor: 'getfeature',
          headingPath: ['GetFeature'],
        },
        {
          service: 'WFS',
          request: 'GetFeature',
          host: '<WFS_SERVICE_URL>',
          path: '/wfs',
          params: [
            {
              name: 'service',
              value: 'wfs',
            },
            {
              name: 'version',
              value: '<WFS_SERVICE_VERSION>',
            },
            {
              name: 'request',
              value: 'GetFeature',
            },
            {
              name: 'typeNames',
              value: 'namespace:featuretype',
            },
            {
              name: 'featureId',
              value: 'FID',
            },
          ],
          page: '/docs/ogc/protocols/ogc-wfs',
          anchor: 'getfeature',
          headingPath: ['GetFeature'],
        },
      ],
      page: '/docs/ogc/protocols/ogc-wfs',
    },
    {
      service: 'CSW',
      versions: ['2.0.2'],
      common: [
        {
          name: 'service',
          required: true,
          values: ['CSW'],
          source: 'example',
        },
        {
          name: 'version',
          required: false,
          values: ['2.0.2'],
          source: 'example',
        },
        {
          name: 'request',
          required: true,
          source: 'example',
        },
      ],
      operations: [
        {
          name: 'Harvest',
          supported: false,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'UnHarvest',
          supported: false,
          kvp: false,
          params: [],
          listed: 'none',
        },
        {
          name: 'GetCapabilities',
          supported: true,
          kvp: true,
          params: [],
          listed: 'example',
        },
        {
          name: 'DescribeRecord',
          supported: true,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'GetRecords',
          supported: true,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'GetRecordById',
          supported: true,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'GetRepositoryItem',
          supported: true,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'GetDomain',
          supported: true,
          kvp: true,
          params: [],
          listed: 'none',
        },
        {
          name: 'Transaction',
          supported: true,
          kvp: false,
          params: [],
          listed: 'none',
        },
      ],
      examples: [
        {
          service: 'CSW',
          request: 'GetCapabilities',
          host: 'http://localhost:8080',
          path: '/csw',
          params: [
            {
              name: 'request',
              value: 'GetCapabilities',
            },
            {
              name: 'service',
              value: 'CSW',
            },
          ],
          page: '/docs/ogc/protocols/ogc-csw/ogc-csw-examples',
          anchor: 'getcapabilities',
          headingPath: ['GetCapabilities'],
        },
      ],
      page: '/docs/ogc/protocols/ogc-csw/ogc-csw',
    },
  ],
};

export { OGC_TABLE };
