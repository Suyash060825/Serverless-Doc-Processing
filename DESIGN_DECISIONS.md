# DocPlatform — Design Decisions

Every non-trivial architecture decision in this project, with rationale.
This document is what distinguishes a portfolio project from a homework assignment.

---

## 1. Why SQS between S3 and the Ingest Lambda (not S3 → Lambda directly)?

**Decision:** S3 ObjectCreated → SQS → Lambda, not S3 → Lambda directly.

**Rationale:**
A direct S3 → Lambda trigger drops the event if Lambda is throttled or unavailable.
SQS acts as a durable buffer: if Lambda is down, messages accumulate safely and are
processed when Lambda recovers. The Dead Letter Queue catches messages that fail
3 times, so no upload is silently lost.

**Trade-off:** Adds ~1–2 seconds of latency for message delivery. Acceptable for
a document processing pipeline where end-to-end time is measured in seconds anyway.

---

## 2. Why Step Functions Express Workflow (not Standard)?

**Decision:** Express Workflow for the 4-state AI pipeline.

**Rationale:**
- Standard Workflow: $0.025 per 1,000 state transitions, 1-year max duration, built-in execution history
- Express Workflow: **free** up to 1M state transitions/month, 5-min max duration, logs to CloudWatch

At dev volume, Express saves the $0.025/1K charge. Our pipeline completes in < 5 min
(Textract ~2 min, Comprehend ~5 sec, DynamoDB write ~50ms). Express fits perfectly.

**Trade-off:** No built-in execution history in the console — logs go to CloudWatch
instead. We enable `includeExecutionData: true` in log config so full input/output
is captured per state. Observability is equivalent, just in a different tool.

---

## 3. Why presigned URLs (not uploading through API Gateway)?

**Decision:** Lambda generates an S3 presigned URL; browser uploads directly to S3.

**Rationale:**
- API Gateway max payload: 10 MB
- Lambda max payload: 6 MB
- Real documents (contracts, reports): easily 10–50 MB
- Presigned URL: browser uploads directly to S3, no Lambda in the data path

Side benefit: Lambda doesn't pay for transfer time or memory during the upload.
A 30 MB PDF upload at 2 MB/s would hold a Lambda invocation for 15 seconds at
peak memory if routed through Lambda.

---

## 4. Why two DynamoDB tables (metadata + entity index) not one?

**Decision:** Separate `doc-platform-metadata` and `doc-platform-entity-index` tables.

**Rationale:**
DynamoDB items have a hard **400 KB per-item limit**. A complex 50-page contract
might produce:
- 80 detected entities × ~50 bytes = 4 KB
- 20 Textract table rows × ~200 bytes = 4 KB
- 500 key phrases × ~30 bytes = 15 KB
- Metadata fields = 2 KB
- Total: ~25 KB per item

That's within the limit today, but adding raw text or more extracted fields
pushes past it. The entity index table has tiny items (~150 bytes each) with
no risk of hitting the limit.

Secondary benefit: entity search queries hit a small dedicated table instead
of a wide document table, reducing read costs.

**Trade-off:** Two tables means two billing dimensions and slightly more complex
cleanup logic (must delete from both tables when a document is removed — handled
by the Streams Lambda).

---

## 5. Why the overloaded GSI pattern for entity search?

**Decision:** GSI-4 `EntitySearchIndex` with composite PK `TYPE#value` (e.g. `PERSON#John Smith`).

**Rationale:**
The naive approach is one GSI per entity type:
- `PersonIndex` (PK: personName)
- `OrgIndex` (PK: orgName)
- `DateIndex` (PK: dateValue)
- ... (8+ types)

DynamoDB has a 20-GSI limit per table. More importantly, this means 8+ index
scan operations for a general "search by entity" query.

The overloaded composite key packs the entity type into the key itself.
One GSI handles all entity types. To search for any person named "John Smith":
`Query(entityKey = "PERSON#John Smith")` — single operation.

**Trade-off:** The composite key is less human-readable in the raw table.
The entity type is also stored as a separate attribute (`entityType`) for
display purposes.

---

## 6. Why DynamoDB Streams as a CDC safety net alongside the Tag Lambda?

**Decision:** Tag Lambda writes entity index rows directly AND a Streams Lambda
reprocesses PROCESSED status transitions as a backup.

**Rationale:**
The Tag Lambda's entity index write can fail independently of the document
status update (network blip, DynamoDB throttle during BatchWrite). If that
happens, the document is PROCESSED but has no entity index entries — it won't
appear in entity search results.

The Streams Lambda detects `status → PROCESSED` transitions and backfills
entity index entries. Since DynamoDB writes are idempotent (same PK = overwrite),
duplicate writes from both paths are safe.

This pattern is called **Change Data Capture (CDC)** — a production pattern
specifically asked about in senior cloud engineering interviews.

---

## 7. Why PAY_PER_REQUEST billing on DynamoDB (not provisioned)?

**Decision:** `BillingMode.PAY_PER_REQUEST` on both tables.

**Rationale:**
Provisioned capacity requires predicting RCU/WCU. Wrong predictions = either
throttling (too low) or wasted spend (too high). PAY_PER_REQUEST charges exactly
for what's used, with automatic scaling — no capacity planning needed.

Free tier: DynamoDB gives 25 RCU + 25 WCU provisioned capacity and 25 GB storage
always free. PAY_PER_REQUEST doesn't use these free tier units, but at dev
volume (< 200M requests/month) the difference is negligible.

**When to switch:** Move to provisioned + auto-scaling when you have stable
traffic patterns and want predictable billing. The switch is one CDK line change.

---

## 8. Why Textract `StartDocumentAnalysis` (async) not `DetectDocumentText` (sync)?

**Decision:** Async `StartDocumentAnalysis` with polling.

**Rationale:**
- `DetectDocumentText` (sync): single-page only, text extraction only, 5 MB max
- `StartDocumentAnalysis` (async): multi-page PDFs, tables + forms + text, 500 MB max

Real-world documents are multi-page. An invoice has a payment table. A contract
has structured fields. `DetectDocumentText` cannot extract tables — a meaningful
limitation for our use case.

**Trade-off:** Async requires polling (5-second intervals, up to 2 min). We handle
this inside the Extract Lambda with a poll loop. The Lambda timeout is set to
3 minutes with a 2-minute poll cap, giving 1 minute of headroom.

---

## 9. Why X-Ray tracing enabled on every Lambda?

**Decision:** `lambda.Tracing.ACTIVE` on all Lambda functions.

**Rationale:**
X-Ray distributed tracing creates a visual map of every request through the system.
When a document fails to process, the X-Ray service map shows exactly which state
(Extract → Analyse → Tag → Notify) failed and how long each took.

Without tracing, debugging a pipeline failure requires manually correlating
CloudWatch log timestamps across 4 separate log groups.

**Cost:** X-Ray free tier = 100,000 traces/month. At 5% sampling rate for
normal requests (100% for errors), we stay well within free tier at dev volume.

---

## 10. Why a separate entity index scan (not a GSI on documentId) for deletions?

**Decision:** Use `ScanCommand` with FilterExpression to find entity index entries
by documentId on deletion, rather than adding a documentId GSI to the entity table.

**Rationale:**
A `documentId` GSI on the entity index table would cost additional storage and
write capacity for every entity write. Deletion is an infrequent path (only when
a document is explicitly deleted or fails processing). The scan with filter is
acceptable at dev volume.

**Trade-off:** At enterprise scale (millions of entity entries), a scan becomes
expensive. The mitigation is documented: add a `DocumentIdIndex` GSI on the
entity table when entity index size exceeds ~100,000 items.

---

## 11. Why CodeStar Connections for GitHub (not a GitHub token in Secrets Manager)?

**Decision:** AWS CodeStar Connection OAuth app, not a personal access token.

**Rationale:**
- Personal access tokens expire, can be revoked, and are tied to a specific user
- CodeStar Connection is an OAuth app installation on the GitHub org/user
- Token rotation is managed by AWS — no manual rotation needed
- Connection is reusable across multiple CodePipeline pipelines

**Setup cost:** Requires one-time manual step in the AWS Console to authorize
the GitHub OAuth app. The connection ARN is then stored in an env var.

---

## 12. Why `deletionProtection: true` and `removalPolicy: RETAIN` on DynamoDB?

**Decision:** Both flags set on both tables.

**Rationale:**
`removalPolicy: RETAIN` prevents CloudFormation from deleting the table on
`cdk destroy`. `deletionProtection: true` is a DynamoDB-level guard that
prevents any delete operation including manual ones in the console.

In production, data is the most valuable asset. No automated process should
be able to destroy it. The correct production data deletion process is:
1. Disable `deletionProtection` (requires explicit intent)
2. Take a PITR backup
3. Delete the table

**For development:** To actually delete tables during dev teardown, disable
`deletionProtection` first: `aws dynamodb update-table --table-name doc-platform-metadata --no-deletion-protection-enabled`

---

## 13. Known trade-offs and planned improvements

| Area | Current | Production improvement |
|---|---|---|
| Entity search | DynamoDB GSI (good) | Add OpenSearch for fuzzy/full-text search |
| Stats endpoint | In-memory aggregation per request | Pre-aggregate via Streams → stats table |
| Status GSI hot partition | Acceptable at dev volume | Add write sharding suffix (PROCESSED#4) |
| Textract polling | Lambda poll loop | EventBridge + SNS completion notification |
| Entity scan on delete | Table scan | Add documentId GSI to entity index table |
| Multi-region | Single region | Route 53 + DynamoDB Global Tables |
