import { z } from 'zod';
import { CONTRACTS, CONTRACT_VERSION, errorBodySchema } from './contracts.js';
import { ROUTES, type RouteDef } from './routes.js';

const BASE_ID = 'https://yuki-core.local/contracts/v1';

type Json = Record<string, unknown>;

/** JSON Schema (2020-12) of a contract, as published under docs/contracts. */
export function contractJsonSchema(name: keyof typeof CONTRACTS): Json {
  const schema = z.toJSONSchema(CONTRACTS[name], {
    target: 'draft-2020-12',
    io: 'output',
    unrepresentable: 'any',
  });
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `${BASE_ID}/${name}.schema.json`,
    'x-contract-version': CONTRACT_VERSION,
    ...Object.fromEntries(Object.entries(schema).filter(([k]) => k !== '$schema')),
  };
}

const response = (route: RouteDef): Json => {
  if ('download' in route.response) {
    return {
      description:
        'A download: `Content-Disposition: attachment`, a gzip of one JSON document (Export).',
      content: {
        'application/gzip': {
          schema: { type: 'string', contentMediaType: 'application/gzip' },
          'x-document-schema': z.toJSONSchema(route.response.download, {
            target: 'draft-2020-12',
            io: 'output',
            unrepresentable: 'any',
          }),
        },
      },
    };
  }
  if ('audio' in route.response) {
    return {
      description: 'Audio bytes.',
      content: {
        [route.response.audio]: {
          schema: { type: 'string', contentMediaType: route.response.audio },
        },
      },
    };
  }
  if ('image' in route.response) {
    return {
      description: 'Image bytes.',
      content: Object.fromEntries(
        route.response.image.map((t) => [t, { schema: { type: 'string', contentMediaType: t } }]),
      ),
    };
  }
  if ('sse' in route.response) {
    return {
      description: 'An event stream; every `data:` line is one LogEvent.',
      content: {
        'text/event-stream': {
          schema: { type: 'string' },
          'x-event-schema': z.toJSONSchema(route.response.sse, {
            target: 'draft-2020-12',
            io: 'output',
            unrepresentable: 'any',
          }),
        },
      },
    };
  }
  return {
    description: 'OK',
    content: {
      'application/json': {
        schema: z.toJSONSchema(route.response, {
          target: 'draft-2020-12',
          io: 'output',
          unrepresentable: 'any',
        }),
      },
    },
  };
};

const errorResponse = (description: string): Json => ({
  description,
  content: {
    'application/json': {
      schema: z.toJSONSchema(errorBodySchema, { target: 'draft-2020-12', io: 'output' }),
    },
  },
});

/** The OpenAPI 3.1 document of the API, generated from the zod schemas (docs/contracts/openapi.json). */
export function buildOpenApi(): Json {
  const paths: Record<string, Json> = {};
  for (const route of ROUTES as readonly RouteDef[]) {
    const query = z.toJSONSchema(route.query, { target: 'draft-2020-12', io: 'input' }) as {
      properties?: Record<string, Json>;
      required?: string[];
    };
    const parameters = [
      ...Object.entries(route.params ?? {}).map(([name, schema]) => ({
        name,
        in: 'path',
        required: true,
        schema: z.toJSONSchema(schema, { target: 'draft-2020-12' }),
      })),
      ...Object.entries(query.properties ?? {}).map(([name, schema]) => {
        const { description, ...rest } = schema as { description?: string } & Json;
        return {
          name,
          in: 'query',
          required: query.required?.includes(name) ?? false,
          ...(description !== undefined ? { description } : {}),
          schema: rest,
        };
      }),
    ];
    const post = route.method === 'POST';
    paths[route.path] = {
      ...paths[route.path],
      [post ? 'post' : 'get']: {
        operationId: route.id,
        summary: route.summary,
        ...(route.description !== undefined ? { description: route.description } : {}),
        ...(route.deprecated === true ? { deprecated: true } : {}),
        parameters,
        ...(route.body !== undefined
          ? {
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: z.toJSONSchema(route.body, { target: 'draft-2020-12', io: 'input' }),
                  },
                },
              },
            }
          : {}),
        responses: {
          [post && route.id !== 'loginTalkDiscord' ? '202' : '200']: response(route),
          '400': errorResponse('Invalid filters (unknown parameter, bad value, bad cursor).'),
          '401': errorResponse(
            route.path.startsWith('/api/v1/talk/') && route.id !== 'loginTalkDiscord'
              ? 'Missing or wrong bearer token, or no live talk session.'
              : 'Missing or wrong bearer token.',
          ),
          '403': errorResponse(
            route.path.startsWith('/api/v1/talk/')
              ? 'Not the talk token (the talk routes take only it).'
              : 'The talk token (it is only for the talk routes).',
          ),
          ...(route.notFound === true ? { '404': errorResponse('Not found.') } : {}),
          '413': errorResponse('A single object larger than max_response_bytes.'),
          '429': errorResponse('Rate limited; see Retry-After.'),
          ...(route.id === 'listLogs' || route.id === 'streamLogs'
            ? { '503': errorResponse('Log store off, or too many live streams.') }
            : route.path.startsWith('/api/v1/talk/')
              ? { '503': errorResponse('The talk page is off, or too many live streams.') }
              : {}),
        },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'yuki-core observability API',
      version: CONTRACT_VERSION,
      description:
        'Owner-only API of the yuki-core daemon: read-only, except two talk page routes. Bound to the Tailscale interface; every request needs `Authorization: Bearer <token>`: the owner token, except the `/api/v1/talk/` routes, which take only the talk app token (and a session in `x-talk-session`, except the Discord login). JSON bodies use camelCase; query parameters use snake_case. Lists are newest first and paged by an opaque `cursor`.',
    },
    servers: [
      {
        url: 'http://{host}:{port}',
        variables: { host: { default: '100.64.0.1' }, port: { default: '8787' } },
      },
    ],
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
    paths,
  };
}

/** Every generated file under docs/contracts (relative name → content). */
export function generateContractFiles(): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of Object.keys(CONTRACTS) as (keyof typeof CONTRACTS)[])
    files.set(`${name}.schema.json`, `${JSON.stringify(contractJsonSchema(name), null, 2)}\n`);
  files.set('openapi.json', `${JSON.stringify(buildOpenApi(), null, 2)}\n`);
  return files;
}
