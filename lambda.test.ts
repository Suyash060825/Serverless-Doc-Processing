/**
 * Unit tests for DocPlatform Lambda handlers
 *
 * Run: npm test
 *
 * Strategy: mock all AWS SDK clients at the module level using jest.mock().
 * Each test sets up the mock return values then asserts on the handler output.
 * No real AWS calls are made — tests run offline and in CI.
 */

import { randomUUID } from 'crypto';

// ── Shared mocks ──────────────────────────────────────────────────────────────

// We mock the AWS SDK modules before importing the handlers
const mockDdbSend = jest.fn();
const mockS3Send  = jest.fn();
const mockSfnSend = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend }) ) },
  PutCommand:    jest.fn(),
  UpdateCommand: jest.fn(),
  GetCommand:    jest.fn(),
  QueryCommand:  jest.fn(),
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client:         jest.fn(() => ({})),
  PutObjectCommand: jest.fn(),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://s3.amazonaws.com/presigned-url'),
}));
jest.mock('@aws-sdk/client-sfn', () => ({
  SFNClient:                jest.fn(() => ({ send: mockSfnSend })),
  StartExecutionCommand:    jest.fn(),
  ExecutionAlreadyExists:   class ExecutionAlreadyExists extends Error {
    constructor() { super(); this.name = 'ExecutionAlreadyExists'; }
  },
}));

// ── Environment setup ─────────────────────────────────────────────────────────
beforeAll(() => {
  process.env['REGION']            = 'us-east-1';
  process.env['TABLE_NAME']        = 'test-table';
  process.env['BUCKET_NAME']       = 'test-bucket';
  process.env['UPLOAD_EXPIRY']     = '900';
  process.env['STATE_MACHINE_ARN'] = 'arn:aws:states:us-east-1:123456789:stateMachine:test';
  process.env['TOPIC_ARN']         = 'arn:aws:sns:us-east-1:123456789:test-topic';
  process.env['LOG_LEVEL']         = 'ERROR'; // Suppress logs during tests
});

beforeEach(() => {
  jest.clearAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// presigned-url Lambda tests
// ─────────────────────────────────────────────────────────────────────────────
describe('presigned-url Lambda', () => {
  // Import inside describe so env vars are set first
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { handler } = require('../lambda/presigned-url/index');

  const makeEvent = (body?: unknown, sub = 'user-123') => ({
    requestContext: { authorizer: { claims: { sub } } },
    body: body !== undefined ? JSON.stringify(body) : null,
    pathParameters: null,
    queryStringParameters: null,
  });

  it('returns 401 when userId missing from claims', async () => {
    const event = makeEvent({ filename: 'test.pdf', contentType: 'application/pdf' }, '');
    const res = await handler(event);
    expect(res.statusCode).toBe(401);
  });

  it('returns 400 when body is missing', async () => {
    const res = await handler(makeEvent(undefined));
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for invalid contentType', async () => {
    const res = await handler(makeEvent({ filename: 'test.pdf', contentType: 'text/html' }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/contentType/);
  });

  it('returns 400 when filename is empty', async () => {
    const res = await handler(makeEvent({ filename: '', contentType: 'application/pdf' }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/filename/);
  });

  it('returns 400 when fileSize exceeds 50MB', async () => {
    const res = await handler(makeEvent({
      filename: 'big.pdf', contentType: 'application/pdf', fileSize: 100 * 1024 * 1024,
    }));
    expect(res.statusCode).toBe(400);
  });

  it('returns presigned URL and documentId on valid request', async () => {
    mockDdbSend.mockResolvedValueOnce({}); // PutCommand success

    const res = await handler(makeEvent({ filename: 'invoice.pdf', contentType: 'application/pdf' }));
    expect(res.statusCode).toBe(200);

    const body = JSON.parse(res.body);
    expect(body).toHaveProperty('documentId');
    expect(body).toHaveProperty('uploadUrl');
    expect(body.uploadUrl).toContain('presigned-url');
    expect(body).toHaveProperty('expiresIn', 900);
  });

  it('returns 500 on DynamoDB failure without leaking error detail', async () => {
    mockDdbSend.mockRejectedValueOnce(new Error('DynamoDB connection refused'));

    const res = await handler(makeEvent({ filename: 'invoice.pdf', contentType: 'application/pdf' }));
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).error).toBe('Internal server error');
    // Must NOT include the raw DynamoDB error message
    expect(res.body).not.toContain('connection refused');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// list-documents Lambda tests
// ─────────────────────────────────────────────────────────────────────────────
describe('list-documents Lambda', () => {
  const { handler } = require('../lambda/list-documents/index');

  const makeEvent = (opts: {
    sub?: string;
    documentId?: string;
    queryParams?: Record<string, string>;
  } = {}) => ({
    requestContext: { authorizer: { claims: { sub: opts.sub ?? 'user-456' } } },
    pathParameters: opts.documentId ? { documentId: opts.documentId } : null,
    queryStringParameters: opts.queryParams ?? null,
  });

  it('returns 401 when no userId', async () => {
    const res = await handler(makeEvent({ sub: '' }));
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 when document not found', async () => {
    mockDdbSend.mockResolvedValueOnce({ Item: undefined });
    const res = await handler(makeEvent({ documentId: 'nonexistent-id' }));
    expect(res.statusCode).toBe(404);
  });

  it('returns 403 when document belongs to a different user (IDOR check)', async () => {
    mockDdbSend.mockResolvedValueOnce({
      Item: { documentId: 'doc-1', userId: 'other-user', status: 'PROCESSED' },
    });
    const res = await handler(makeEvent({ sub: 'attacker-user', documentId: 'doc-1' }));
    expect(res.statusCode).toBe(403);
  });

  it('returns document when userId matches', async () => {
    mockDdbSend.mockResolvedValueOnce({
      Item: { documentId: 'doc-1', userId: 'user-456', status: 'PROCESSED' },
    });
    const res = await handler(makeEvent({ documentId: 'doc-1' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).documentId).toBe('doc-1');
  });

  it('returns 400 for invalid status filter', async () => {
    const res = await handler(makeEvent({ queryParams: { status: 'INVALID_STATUS' } }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/status/);
  });

  it('returns 400 for invalid nextToken', async () => {
    const res = await handler(makeEvent({ queryParams: { nextToken: 'not-valid-base64url$$' } }));
    expect(res.statusCode).toBe(400);
  });

  it('returns paginated list with nextToken', async () => {
    const lastKey = { documentId: 'doc-last', userId: 'user-456', createdAt: '2024-01-01' };
    mockDdbSend.mockResolvedValueOnce({
      Items: [{ documentId: 'doc-1', userId: 'user-456' }],
      Count: 1,
      LastEvaluatedKey: lastKey,
    });

    const res = await handler(makeEvent());
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.documents).toHaveLength(1);
    expect(body.nextToken).toBeTruthy(); // Pagination cursor returned
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// shared/errors tests
// ─────────────────────────────────────────────────────────────────────────────
describe('shared/errors', () => {
  const { ValidationError, ExtractionError, StateConflictError, serializeError } =
    require('../lambda/shared/errors');

  it('ValidationError has correct name and retryable=false', () => {
    const err = new ValidationError('bad input');
    expect(err.name).toBe('ValidationError');
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('bad input');
  });

  it('ExtractionError is retryable by default', () => {
    const err = new ExtractionError('textract failed');
    expect(err.retryable).toBe(true);
  });

  it('ExtractionError can be non-retryable', () => {
    const err = new ExtractionError('permanent failure', false);
    expect(err.retryable).toBe(false);
  });

  it('serializeError strips stack trace from DocPlatformError', () => {
    const err = new ValidationError('test');
    const s = serializeError(err);
    expect(s).toEqual({ code: 'ValidationError', message: 'test' });
    expect(s).not.toHaveProperty('stack');
  });

  it('serializeError handles plain Error', () => {
    const err = new Error('oops');
    const s = serializeError(err);
    expect(s.message).toBe('oops');
  });

  it('serializeError handles non-Error values', () => {
    const s = serializeError('string error');
    expect(s.code).toBe('UnknownError');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// shared/env tests
// ─────────────────────────────────────────────────────────────────────────────
describe('shared/env', () => {
  const { requireEnv, optionalEnv } = require('../lambda/shared/env');

  it('requireEnv returns value when set', () => {
    process.env['TEST_VAR'] = 'hello';
    expect(requireEnv('TEST_VAR')).toBe('hello');
  });

  it('requireEnv throws when missing', () => {
    delete process.env['MISSING_VAR'];
    expect(() => requireEnv('MISSING_VAR')).toThrow('MISSING_VAR');
  });

  it('optionalEnv returns default when unset', () => {
    delete process.env['OPT_VAR'];
    expect(optionalEnv('OPT_VAR', 'default')).toBe('default');
  });

  it('optionalEnv returns value when set', () => {
    process.env['OPT_VAR'] = 'set';
    expect(optionalEnv('OPT_VAR', 'default')).toBe('set');
  });
});
