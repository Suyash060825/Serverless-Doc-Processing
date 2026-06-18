# DocPlatform — Serverless Intelligent Document Processing Platform

A production-grade AWS serverless platform that ingests documents, extracts text and entities using AI, indexes them for search, and delivers real-time notifications — built entirely within the AWS Free Tier.

---

## Architecture

```
                        ┌──────────────────────────────────────────────────┐
                        │                  API Gateway                     │
                        │  POST /upload-url  GET /documents  GET /search   │
                        │  GET /documents/{id}               GET /stats    │
                        └───────────────┬──────────────────────────────────┘
                                        │ Cognito JWT auth
                    ┌───────────────────┼───────────────────┐
                    ▼                   ▼                   ▼
             PresignedUrl λ      ListDocuments λ        Search λ
                    │                                       │
              S3 Presigned                         GSI-4 EntitySearchIndex
              PUT URL                              GSI-3 CategoryDateIndex
                    │                              GSI-1 StatusIndex
                    ▼                              GSI-2 UserDateIndex
             S3 Document Bucket
                    │ ObjectCreated
                    ▼
                SQS Queue ──► DLQ (after 3 failures)
                    │
                Ingest λ
                    │
          StartExecution (idempotent)
                    │
       ┌────────────────────────────┐
       │     Step Functions         │
       │  Express Workflow          │
       │                            │
       │  [Extract] ── Textract     │  async, polls until done
       │      ↓                     │
       │  [Analyse] ── Comprehend   │  entities, key phrases, sentiment
       │      ↓                     │
       │  [Tag]    ── DynamoDB      │  PROCESSED + entity index write
       │      ↓                     │
       │  [Notify] ── SNS email     │  success/failure notification
       │                            │
       │  Any error → FailureHandler│  → FAILED + email
       └────────────────────────────┘
                    │
      DynamoDB Streams (CDC)
                    │
               Streams λ ──── entity index backfill / cleanup

       CloudWatch Dashboards + Alarms + X-Ray + Budget
       CodePipeline: GitHub → Build → Test → Staging → Approve → Prod
```

## Free Tier Cost Breakdown

| Service | Free Tier | Estimated Usage | Cost |
|---|---|---|---|
| Lambda | 1M req + 400K GB-s/mo (always free) | ~500 invocations | $0 |
| API Gateway | 1M REST calls/mo (12-mo) | ~300 calls | $0 |
| S3 | 5 GB + 20K GET (12-mo) | ~50 MB | $0 |
| SQS | 1M req/mo (always free) | ~300 messages | $0 |
| DynamoDB | 25 GB + 25 WCU/RCU (always free) | < 1 GB | $0 |
| Cognito | 50K MAUs (always free) | 1 user | $0 |
| Step Functions Express | 1M transitions/mo (always free) | ~50 executions | $0 |
| Textract | 1,000 pages/mo (12-mo) | ~50 pages | $0 |
| Comprehend | 50K units/mo (12-mo) | ~50 docs | $0 |
| SNS | 1,000 emails/mo (always free) | ~50 emails | $0 |
| X-Ray | 100K traces/mo (always free) | ~500 traces | $0 |
| CloudWatch | 10 alarms + 3 dashboards free | 8 alarms, 1 dashboard | $0 |
| CodeBuild | 100 build-min/mo (12-mo) | ~30 min | $0 |
| CodePipeline | 1 free pipeline (12-mo) | 1 pipeline | $0 |
| KMS CMK | $1/key/mo | 1 key | **$1** |

**Total estimated monthly cost: ~$1**

To get to absolute $0: remove the KMS CMK and use AWS-managed encryption on each service.

## Project Structure

```
doc-platform/
├── bin/
│   └── app.ts                      # CDK app entry — all stacks wired here
├── lib/
│   └── stacks/
│       ├── storage-stack.ts        # S3, SQS, DLQ, DynamoDB (2 tables, 4 GSIs), KMS
│       ├── auth-stack.ts           # Cognito User Pool + Identity Pool
│       ├── api-stack.ts            # API Gateway, Cognito authorizer, 4 routes
│       ├── pipeline-stack.ts       # Step Functions 4-state AI pipeline
│       ├── ingest-stack.ts         # SQS consumer → Step Functions trigger
│       ├── search-stack.ts         # DynamoDB Streams CDC + Stats Lambda
│       ├── observability-stack.ts  # CloudWatch dashboards, alarms, X-Ray, budget
│       └── cicd-stack.ts           # CodePipeline: GitHub → test → staging → prod
├── lambda/
│   ├── shared/
│   │   ├── logger.ts               # Structured JSON logger (CloudWatch Logs Insights)
│   │   ├── env.ts                  # requireEnv() — fails fast at cold start
│   │   └── errors.ts               # Typed error classes + serializeError()
│   ├── presigned-url/index.ts      # POST /documents/upload-url
│   ├── list-documents/index.ts     # GET /documents, GET /documents/{id}
│   ├── search/index.ts             # GET /documents/search (4 query modes)
│   ├── stats/index.ts              # GET /documents/stats
│   ├── ingest/index.ts             # SQS consumer → Step Functions StartExecution
│   ├── extract/index.ts            # Textract async extraction
│   ├── analyse/index.ts            # Comprehend NLP (entities, phrases, sentiment)
│   ├── tag/index.ts                # Merge results → DynamoDB PROCESSED
│   ├── notify/index.ts             # SNS success/failure notifications
│   └── streams/index.ts            # DynamoDB Streams CDC processor
├── test/
│   └── lambda.test.ts              # Unit tests (Jest, mocked AWS SDK)
├── DESIGN_DECISIONS.md             # Architecture rationale for every key decision
├── .env.example                    # Environment variable template
├── .gitignore
├── cdk.json
├── jest.config.js
├── package.json
└── tsconfig.json
```

## Setup and Deploy

### Prerequisites

```bash
node --version    # >= 18
aws --version     # AWS CLI configured with your account
cdk --version     # npm install -g aws-cdk
```

### 1. Clone and install

```bash
git clone https://github.com/YOUR_USERNAME/doc-platform
cd doc-platform
cp .env.example .env
# Edit .env with your values
npm install
```

### 2. Bootstrap CDK (once per account/region)

```bash
source .env  # or export vars manually
cdk bootstrap aws://${CDK_DEFAULT_ACCOUNT}/${CDK_DEFAULT_REGION}
```

### 3. Deploy (in order)

```bash
# Deploy all stacks at once
npm run deploy

# Or deploy individually (useful for iterating on one stack)
npm run deploy:storage      # Week 1: S3, SQS, DLQ, DynamoDB, KMS
npm run deploy:auth         # Week 1: Cognito
npm run deploy:api          # Week 1: API Gateway + Lambda functions
npm run deploy:pipeline     # Week 2: Step Functions + AI Lambda functions
npm run deploy:ingest       # Week 2: SQS consumer
npm run deploy:search       # Week 3: Streams + Stats
npm run deploy:observability # Week 4: CloudWatch + Alarms + Budget
npm run deploy:cicd         # Week 4: CodePipeline (requires GitHub setup)
```

### 4. Run tests

```bash
npm test
npm test -- --coverage    # With coverage report
```

### 5. Check what will change before deploying

```bash
npm run diff              # Diff all stacks
cdk diff DocPlatform-Storage  # Diff a specific stack
```

### 6. Tear down (dev only)

```bash
npm run destroy
# Note: S3 and DynamoDB tables have removalPolicy: RETAIN and deletionProtection: true
# They will NOT be deleted by cdk destroy. This is intentional — protect your data.
```

## API Reference

### Authentication

All endpoints require a Cognito JWT in the Authorization header:
```
Authorization: Bearer <idToken>
```

Obtain tokens via Cognito hosted UI or directly with the SRP auth flow.

### Endpoints

#### POST /documents/upload-url

Generate a presigned S3 upload URL.

```json
// Request
{ "filename": "invoice.pdf", "contentType": "application/pdf", "fileSize": 204800 }

// Response
{
  "documentId": "550e8400-e29b-41d4-a716-446655440000",
  "uploadUrl": "https://s3.amazonaws.com/...",
  "expiresIn": 900,
  "expiresAt": "2024-03-15T10:00:00.000Z"
}
```

After receiving `uploadUrl`, PUT the file directly to S3:
```bash
curl -X PUT -H "Content-Type: application/pdf" --data-binary @invoice.pdf "$uploadUrl"
```

#### GET /documents

List documents for the authenticated user.

Query params: `?status=PROCESSED&limit=20&nextToken=...`

#### GET /documents/{documentId}

Get single document metadata including entities, tags, key phrases.

#### GET /documents/search

Multi-mode document search.

```
# Entity search
GET /documents/search?entityType=PERSON&entityValue=John+Smith

# Category filter with date range
GET /documents/search?category=INVOICE&from=2024-01-01&to=2024-03-31

# Status filter
GET /documents/search?status=FAILED

# All documents in date range
GET /documents/search?from=2024-03-01

# Pagination
GET /documents/search?entityType=ORGANIZATION&entityValue=Acme+Corp&limit=10&nextToken=...
```

Valid `entityType` values: `PERSON`, `ORGANIZATION`, `LOCATION`, `DATE`, `QUANTITY`, `COMMERCIAL_ITEM`, `TITLE`, `EVENT`

Valid `category` values: `INVOICE`, `CONTRACT`, `RESUME`, `REPORT`, `RECEIPT`, `GENERAL`

#### GET /documents/stats

Per-user analytics.

```json
{
  "summary": {
    "total": 47,
    "byStatus":   { "PROCESSED": 43, "PENDING": 2, "FAILED": 2 },
    "byCategory": { "INVOICE": 20, "CONTRACT": 15, "RESUME": 8, "GENERAL": 4 },
    "bySentiment": { "NEUTRAL": 28, "POSITIVE": 12, "NEGATIVE": 3 }
  },
  "processing": {
    "avgProcessingTimeMs": 8432,
    "p95ProcessingTimeMs": 14200,
    "successRate": 91.5,
    "totalProcessed": 43,
    "totalFailed": 2
  },
  "content": {
    "totalPages": 312,
    "totalWords": 84021,
    "avgPagesPerDoc": 7.2,
    "topEntities": [
      { "type": "PERSON", "value": "John Smith", "count": 8 }
    ]
  },
  "recentActivity": [
    { "date": "2024-03-15", "count": 5 }
  ]
}
```

## Document Status Lifecycle

```
PENDING     presigned-url Lambda created the record; upload not confirmed
QUEUED      S3 upload confirmed; ingest Lambda updated the record
PROCESSING  Step Functions pipeline started
PROCESSED   All 4 states completed; entity index written; email sent
FAILED      Pipeline failed after all retries; message in DLQ; email sent
```

## CI/CD Setup (Week 4)

Before deploying the `DocPlatform-Cicd` stack:

1. Create a GitHub CodeStar Connection:
   AWS Console → Developer Tools → Connections → Create connection → GitHub → Authorize

2. Copy the connection ARN to `.env`:
   ```
   CODESTAR_CONNECTION_ARN=arn:aws:codestar-connections:us-east-1:...
   ```

3. Deploy:
   ```bash
   GITHUB_OWNER=you GITHUB_REPO=doc-platform npm run deploy:cicd
   ```

4. Activate the pipeline:
   AWS Console → CodePipeline → doc-platform-pipeline → Settings → Update pending connection

The pipeline runs on every push to `main`:
- **Build**: `tsc --noEmit` + `jest` + `cdk synth`
- **Deploy-Dev**: `cdk deploy --all` to dev
- **Approve-Prod**: Manual gate — review CloudWatch dashboard, then approve
- **Deploy-Prod**: `cdk deploy --all` with `ENVIRONMENT=prod`

## Observability

After deploying `DocPlatform-Observability`, open:

- **CloudWatch Dashboard**: AWS Console → CloudWatch → Dashboards → DocPlatform-Overview
- **X-Ray Service Map**: AWS Console → X-Ray → Service Map (filter by `doc-platform-*`)
- **Alarms**: AWS Console → CloudWatch → Alarms (8 alarms covering DLQ, error rates, throttles, duration)

Alarms configured:
1. DLQ depth > 0 (document processing failure)
2. Extract Lambda error rate > 1%
3. Analyse Lambda error rate > 1%
4. Tag Lambda error rate > 1%
5. Ingest Lambda error rate > 1%
6. Streams Lambda error rate > 1%
7. API Gateway 5xx > 5 in 5 minutes
8. Lambda throttles > 0 (any pipeline function)
9. Extract P95 duration > 100s (approaching timeout)
