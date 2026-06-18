#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { StorageStack }      from '../lib/stacks/storage-stack';
import { AuthStack }         from '../lib/stacks/auth-stack';
import { ApiStack }          from '../lib/stacks/api-stack';
import { IngestStack }       from '../lib/stacks/ingest-stack';
import { PipelineStack }     from '../lib/stacks/pipeline-stack';
import { SearchStack }       from '../lib/stacks/search-stack';
import { ObservabilityStack } from '../lib/stacks/observability-stack';
import { CicdStack }         from '../lib/stacks/cicd-stack';

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region:  process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
};

const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL ?? 'you@example.com';

// ─────────────────────────────────────────────────────────────────────────────
// Week 1: Core infrastructure
// ─────────────────────────────────────────────────────────────────────────────
const storage = new StorageStack(app, 'DocPlatform-Storage', { env });
const auth    = new AuthStack(app, 'DocPlatform-Auth', { env });

const api = new ApiStack(app, 'DocPlatform-Api', {
  env,
  documentBucket:   storage.documentBucket,
  metadataTable:    storage.metadataTable,
  entityIndexTable: storage.entityIndexTable,
  userPool:         auth.userPool,
});
api.addDependency(storage);
api.addDependency(auth);

// ─────────────────────────────────────────────────────────────────────────────
// Week 2: AI extraction pipeline
// ─────────────────────────────────────────────────────────────────────────────
const pipeline = new PipelineStack(app, 'DocPlatform-Pipeline', {
  env,
  documentBucket:   storage.documentBucket,
  metadataTable:    storage.metadataTable,
  entityIndexTable: storage.entityIndexTable,
  notifyEmail:      NOTIFY_EMAIL,
});
pipeline.addDependency(storage);

const ingest = new IngestStack(app, 'DocPlatform-Ingest', {
  env,
  documentQueue:   storage.documentQueue,
  deadLetterQueue: storage.deadLetterQueue,
  metadataTable:   storage.metadataTable,
  stateMachine:    pipeline.stateMachine,
});
ingest.addDependency(pipeline);

// ─────────────────────────────────────────────────────────────────────────────
// Week 3: Search, entity index, stats
// ─────────────────────────────────────────────────────────────────────────────
const search = new SearchStack(app, 'DocPlatform-Search', {
  env,
  metadataTable:    storage.metadataTable,
  entityIndexTable: storage.entityIndexTable,
  api:              api.api,
  userPool:         auth.userPool,
});
search.addDependency(storage);
search.addDependency(api);

// ─────────────────────────────────────────────────────────────────────────────
// Week 4: Observability
// ─────────────────────────────────────────────────────────────────────────────
new ObservabilityStack(app, 'DocPlatform-Observability', {
  env,
  // API Lambdas (resolved from ApiStack — we import by function name)
  presignedUrlFn:  api.presignedUrlFn,
  listDocumentsFn: api.listDocumentsFn,
  searchFn:        api.searchFn,
  statsFn:         search.statsLambda,
  // Pipeline Lambdas (resolved from PipelineStack)
  extractFn:       pipeline.extractFn,
  analyseFn:       pipeline.analyseFn,
  tagFn:           pipeline.tagFn,
  notifyFn:        pipeline.notifyFn,
  // Other
  ingestFn:        ingest.ingestLambda,
  streamsFn:       search.streamsLambda,
  // Infrastructure
  api:             api.api,
  deadLetterQueue: storage.deadLetterQueue,
  // Config
  alarmEmail:       NOTIFY_EMAIL,
  monthlyBudgetUsd: 10,
});

// ─────────────────────────────────────────────────────────────────────────────
// Week 4: CI/CD — only deploy if GitHub config is provided
// ─────────────────────────────────────────────────────────────────────────────
const githubOwner  = process.env.GITHUB_OWNER;
const githubRepo   = process.env.GITHUB_REPO;
const githubBranch = process.env.GITHUB_BRANCH ?? 'main';

if (githubOwner && githubRepo) {
  new CicdStack(app, 'DocPlatform-Cicd', {
    env,
    githubOwner,
    githubRepo,
    githubBranch,
    notifyEmail: NOTIFY_EMAIL,
  });
} else {
  // Not an error — CI/CD stack requires manual GitHub setup first
  // Run: export GITHUB_OWNER=you GITHUB_REPO=doc-platform && cdk deploy DocPlatform-Cicd
}

// ─────────────────────────────────────────────────────────────────────────────
// Global tags (appear on every resource in every stack)
// ─────────────────────────────────────────────────────────────────────────────
cdk.Tags.of(app).add('Project',     'DocPlatform');
cdk.Tags.of(app).add('Environment', process.env.ENVIRONMENT ?? 'dev');
cdk.Tags.of(app).add('ManagedBy',   'CDK');
cdk.Tags.of(app).add('CostCenter',  'DocPlatform');
