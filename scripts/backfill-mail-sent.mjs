// One-off: fills the Sent folder (SENT#<mailbox> rows, api/mail/store.mjs) from mail sent before it existed.
// Safe to run again: each conversation's row is rewritten with its latest outgoing message.
//   AWS_PROFILE=default node scripts/backfill-mail-sent.mjs [table]   (default table: lyrsoft-work)
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { createMailStore } from '../api/mail/store.mjs';

const table = process.argv[2] || 'lyrsoft-work';
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' }));
const store = createMailStore({ ddb, s3: null, table, bucket: null });

const latest = new Map(); // mailbox|thread -> newest outgoing message
let ExclusiveStartKey;
let scanned = 0;
do {
  const page = await ddb.send(new ScanCommand({
    TableName: table,
    FilterExpression: 'begins_with(PK, :t) AND begins_with(SK, :m) AND direction = :out',
    ExpressionAttributeValues: { ':t': 'THREAD#', ':m': 'MSG#', ':out': 'out' },
    ProjectionExpression: 'threadId, mailbox, createdAt, #to',
    ExpressionAttributeNames: { '#to': 'to' },
    ExclusiveStartKey,
  }));
  scanned += page.ScannedCount;
  for (const m of page.Items || []) {
    if (!m.mailbox || !m.threadId) continue;
    const key = `${m.mailbox}|${m.threadId}`;
    if (!latest.has(key) || latest.get(key).createdAt < m.createdAt) latest.set(key, m);
  }
  ExclusiveStartKey = page.LastEvaluatedKey;
} while (ExclusiveStartKey);

let written = 0;
for (const m of latest.values()) {
  const thread = (await ddb.send(new GetCommand({ TableName: table, Key: { PK: `MAILBOX#${m.mailbox}`, SK: `THREAD#${m.threadId}` } }))).Item;
  if (!thread) continue;
  await store.markSent(m.mailbox, m.threadId, m.createdAt, (m.to || [])[0] || '');
  written++;
}
console.log(`Scanned ${scanned} items; ${written} conversations added to Sent across ${new Set([...latest.values()].map((m) => m.mailbox)).size} mailboxes.`);
