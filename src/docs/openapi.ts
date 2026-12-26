export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'High-concurrency order dispatch, live rider tracking (SSE), HMAC-verified payments, and grounded AI support backend.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'INVALID_TRANSITION' },
              message: { type: 'string' },
              details: { type: 'object' },
              requestId: { type: 'string' },
            },
            required: ['code', 'message'],
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'ord_abc123def4567890' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number', example: 450 },
          subtotal: { type: 'number', example: 450 },
          surge_multiplier: { type: 'number', example: 1.0 },
          payment_status: {
            type: 'string',
            enum: ['PENDING', 'PAID', 'FAILED', 'REFUNDED'],
          },
          customer_id: { type: 'string' },
          restaurant_id: { type: 'string' },
          rider_id: { type: 'string', nullable: true },
          batch_id: { type: 'string', nullable: true },
          eta_seconds: { type: 'integer', nullable: true },
          eta_minutes: { type: 'integer', nullable: true },
          delay_reason: { type: 'string', nullable: true },
          pickup: {
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' } },
          },
          dropoff: {
            type: 'object',
            properties: {
              lat: { type: 'number' },
              lng: { type: 'number' },
              address: { type: 'string', nullable: true },
            },
          },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                quantity: { type: 'integer' },
                unit_price: { type: 'number' },
              },
            },
          },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        tags: ['System'],
        responses: { '200': { description: 'Service is healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a customer, restaurant, or rider account',
        tags: ['Auth'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer', minimum: 1, maximum: 10 },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'User created with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login and obtain JWT token',
        tags: ['Auth'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Authenticated' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/auth/me': {
      get: {
        summary: 'Get authenticated user profile',
        tags: ['Auth'],
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Current user' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order idempotently',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: 'header',
            name: 'Idempotency-Key',
            required: true,
            schema: { type: 'string' },
            description: 'Unique key preventing duplicate order creation on retries',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items', 'dropoff'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['name', 'quantity', 'unit_price'],
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer', example: 2 },
                        unit_price: { type: 'number', example: 180 },
                      },
                    },
                  },
                  dropoff: {
                    type: 'object',
                    required: ['lat', 'lng'],
                    properties: {
                      lat: { type: 'number', example: 12.975 },
                      lng: { type: 'number', example: 77.605 },
                      address: { type: 'string' },
                    },
                  },
                  notes: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Order created (or idempotently replayed)',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '400': { description: 'Missing Idempotency-Key or validation error' },
          '409': { description: 'Idempotency-Key reused with different payload' },
        },
      },
      get: {
        summary: 'List orders visible to current user',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'query', name: 'status', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'integer' } },
        ],
        responses: { '200': { description: 'List of orders' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details with live ETA and rider location',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Order object',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order state machine (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED)',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Transition succeeded' },
          '402': { description: 'Payment required before accepting order' },
          '409': { description: 'Illegal state machine transition' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live tracking stream via Server-Sent Events (SSE)',
        tags: ['Tracking'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          {
            in: 'query',
            name: 'token',
            schema: { type: 'string' },
            description: 'Optional JWT token for browser EventSource',
          },
        ],
        responses: {
          '200': {
            description: 'SSE stream emitting snapshot, status.updated, rider.assigned, rider.location, order.batched',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/api/riders/nearby': {
      get: {
        summary: 'Find nearby online riders (Redis GEO / spatial grid)',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'query', name: 'lat', required: true, schema: { type: 'number' } },
          { in: 'query', name: 'lng', required: true, schema: { type: 'number' } },
          { in: 'query', name: 'radius_km', schema: { type: 'number', default: 5 } },
        ],
        responses: { '200': { description: 'Nearby online riders' } },
      },
    },
    '/api/riders/{id}': {
      get: {
        summary: 'Get rider profile and live location',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Rider details' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest high-frequency rider GPS ping (every 5s)',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 12.9716 },
                  lng: { type: 'number', example: 77.5946 },
                  heading: { type: 'number', example: 90 },
                  speed_mps: { type: 'number', example: 7.5 },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested and ETA broadcast to active orders' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active unexpired dispatch offers for a rider',
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Active offers',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    offers: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          offer_id: { type: 'string' },
                          order_id: { type: 'string' },
                          expires_at: { type: 'string' },
                          distance_km: { type: 'number' },
                          batch_with_order_id: { type: 'string', nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a dispatch offer (zero double-assignment, capacity & timeout enforced)',
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and rider assigned' },
          '409': { description: 'Offer expired, already assigned, or rider at capacity' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/reject': {
      post: {
        summary: 'Reject a dispatch offer and trigger immediate reassignment',
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { in: 'path', name: 'id', required: true, schema: { type: 'string' } },
          { in: 'path', name: 'offerId', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer rejected' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook (HMAC-SHA256 + replay window + idempotency)',
        tags: ['Payments'],
        parameters: [
          {
            in: 'header',
            name: 'X-Signature',
            required: true,
            schema: { type: 'string' },
            description: 'Format: t=<unix_seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw_body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string', example: 'evt_12345' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook processed (or deduplicated idempotently)' },
          '401': { description: 'Invalid signature or expired timestamp' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support assistant (tool-calling over live order data + delay classification)',
        tags: ['AI Support'],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer with tool_calls trace and delay_reason' } },
      },
    },
    '/api/ops/metrics': {
      get: {
        summary: 'Live operational metrics, queue depth, surge multiplier, and capacity invariants',
        tags: ['Ops'],
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Metrics snapshot' } },
      },
    },
    '/api/ops/delays': {
      get: {
        summary: 'Classified delay reasons for all active orders',
        tags: ['Ops'],
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Delay breakdown' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Automated evaluation hook (enabled via ENABLE_EVAL_HOOKS=true)',
        tags: ['Eval'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', default: 5 },
                  restaurants: { type: 'integer', default: 1 },
                  customers: { type: 'integer', default: 1 },
                  near: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number', example: 12.9716 },
                      lng: { type: 'number', example: 77.5946 },
                    },
                  },
                  rider_capacity: { type: 'integer', default: 2 },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Created actors with tokens' },
          '403': { description: 'ENABLE_EVAL_HOOKS is false' },
        },
      },
    },
  },
} as const;
