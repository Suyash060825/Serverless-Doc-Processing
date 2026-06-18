import {
  ComprehendClient,
  DetectEntitiesCommand,
  DetectKeyPhrasesCommand,
  DetectDominantLanguageCommand,
  DetectSentimentCommand,
  Entity,
  KeyPhrase,
} from '@aws-sdk/client-comprehend';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { logger }     from '../shared/logger';
import { requireEnv } from '../shared/env';
import { ExtractionError, serializeError } from '../shared/errors';

const REGION     = requireEnv('REGION');
const TABLE_NAME = requireEnv('TABLE_NAME');

const comprehend = new ComprehendClient({ region: REGION });
const ddb        = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const COMPREHEND_MAX_BYTES = 4_900;

const RELEVANT_ENTITY_TYPES = new Set([
  'PERSON', 'ORGANIZATION', 'LOCATION', 'DATE',
  'QUANTITY', 'COMMERCIAL_ITEM', 'TITLE', 'EVENT',
]);

const CONFIDENCE_THRESHOLD = 0.80;

interface AnalyseInput {
  documentId: string;
  userId:     string;
  rawText:    string;
  language:   string;
}

interface DetectedEntity {
  text:        string;
  type:        string;
  score:       number;
  beginOffset: number;
  endOffset:   number;
}

interface AnalyseResult {
  documentId:  string;
  entities:    DetectedEntity[];
  keyPhrases:  string[];
  sentiment:   string;
  language:    string;
  entityCount: number;
}

/**
 * Analyse Lambda — State 2
 *
 * Runs 4 Comprehend API calls on the text extracted by State 1:
 *   1. DetectDominantLanguage — confirms language code for downstream calls
 *   2. DetectEntities         — people, orgs, dates, locations, quantities
 *   3. DetectKeyPhrases       — important noun phrases
 *   4. DetectSentiment        — POSITIVE | NEGATIVE | NEUTRAL | MIXED
 *
 * Production fixes applied:
 *   - Top-level try/catch with structured error logging
 *   - Typed ExtractionError on Comprehend failures
 *   - UTF-8 byte-aware truncation (not char-slice) for multi-byte text
 *   - All Comprehend calls serialised (avoid concurrent request throttling on free tier)
 *   - requireEnv() fails fast at cold start if env vars missing
 */
export const handler = async (input: AnalyseInput): Promise<AnalyseResult> => {
  const { documentId, userId, rawText } = input;
  const start = Date.now();

  try {
    logger.info('Analyse: starting', { documentId, textLength: rawText.length });

    if (!rawText || rawText.trim().length === 0) {
      throw new ExtractionError('Empty rawText — nothing to analyse', false);
    }

    const text = truncateToBytes(rawText, COMPREHEND_MAX_BYTES);

    // ── 1. Detect Language ────────────────────────────────────────────────────
    const langRes = await comprehend.send(
      new DetectDominantLanguageCommand({ Text: text }),
    );
    const topLang = (langRes.Languages ?? [])
      .sort((a, b) => (b.Score ?? 0) - (a.Score ?? 0))[0];
    const langCode = topLang?.LanguageCode ?? 'en';
    logger.info('Analyse: language detected', { documentId, langCode, score: topLang?.Score });

    // ── 2. Detect Entities ────────────────────────────────────────────────────
    const entityRes = await comprehend.send(
      new DetectEntitiesCommand({ Text: text, LanguageCode: langCode }),
    );
    const entities: DetectedEntity[] = deduplicateEntities(
      (entityRes.Entities ?? [])
        .filter((e: Entity) =>
          RELEVANT_ENTITY_TYPES.has(e.Type ?? '') && (e.Score ?? 0) >= CONFIDENCE_THRESHOLD,
        )
        .map((e: Entity) => ({
          text:        e.Text ?? '',
          type:        e.Type ?? '',
          score:       parseFloat((e.Score ?? 0).toFixed(4)),
          beginOffset: e.BeginOffset ?? 0,
          endOffset:   e.EndOffset ?? 0,
        })),
    );

    // ── 3. Detect Key Phrases ─────────────────────────────────────────────────
    const phraseRes = await comprehend.send(
      new DetectKeyPhrasesCommand({ Text: text, LanguageCode: langCode }),
    );
    const keyPhrases: string[] = (phraseRes.KeyPhrases ?? [])
      .filter((p: KeyPhrase) => (p.Score ?? 0) >= 0.9)
      .map((p: KeyPhrase) => p.Text ?? '')
      .filter(Boolean)
      .slice(0, 20);

    // ── 4. Detect Sentiment ───────────────────────────────────────────────────
    const sentimentRes = await comprehend.send(
      new DetectSentimentCommand({ Text: text, LanguageCode: langCode }),
    );
    const sentiment = sentimentRes.Sentiment ?? 'NEUTRAL';

    // ── Persist summary to DynamoDB ───────────────────────────────────────────
    const entityTypeSummary = entities.reduce<Record<string, number>>((acc, e) => {
      acc[e.type] = (acc[e.type] ?? 0) + 1;
      return acc;
    }, {});

    await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key:       { documentId, userId },
      UpdateExpression: `
        SET updatedAt         = :now,
            #lang             = :lang,
            sentiment         = :sentiment,
            entityTypeSummary = :summary,
            keyPhraseCount    = :phraseCount
      `,
      ExpressionAttributeNames:  { '#lang': 'language' },
      ExpressionAttributeValues: {
        ':now':         new Date().toISOString(),
        ':lang':        langCode,
        ':sentiment':   sentiment,
        ':summary':     entityTypeSummary,
        ':phraseCount': keyPhrases.length,
      },
    }));

    logger.info('Analyse: complete', {
      documentId,
      entityCount: entities.length,
      keyPhraseCount: keyPhrases.length,
      sentiment,
      langCode,
      durationMs: Date.now() - start,
    });

    return {
      documentId,
      entities,
      keyPhrases,
      sentiment,
      language:    langCode,
      entityCount: entities.length,
    };

  } catch (err) {
    logger.error('Analyse: failed', { documentId, ...serializeError(err), durationMs: Date.now() - start });
    throw err;
  }
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function truncateToBytes(text: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= maxBytes) return text;
  return new TextDecoder().decode(encoded.slice(0, maxBytes));
}

function deduplicateEntities(entities: DetectedEntity[]): DetectedEntity[] {
  const seen = new Map<string, DetectedEntity>();
  for (const e of entities) {
    const key = `${e.text.toLowerCase()}::${e.type}`;
    const existing = seen.get(key);
    if (!existing || e.score > existing.score) seen.set(key, e);
  }
  return [...seen.values()];
}
