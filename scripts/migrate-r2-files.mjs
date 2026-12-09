import pg from "pg";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

const url = process.env.MIGRATION_DATABASE_URL;
const endpoint = process.env.R2_ENDPOINT;
const bucket = process.env.R2_BUCKET;
const accessKeyId = process.env.R2_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
if (!url) throw new Error("MIGRATION_DATABASE_URL is required");
if (!endpoint || !bucket || !accessKeyId || !secretAccessKey)
  throw new Error("R2 credentials are required to migrate attachments");
const client = new pg.Client({ connectionString: url });
const s3 = new S3Client({ endpoint, region: "auto", forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } });
await client.connect();
const sources = [
  ["documents", "content", "documents", "mime_type"],
  ["hr_documents", "content", "hr-documents", "mime_type"],
  ["leave_attachments", "content", "leave-attachments", "mime_type"],
  ["fin_attachments", "content", "finance-attachments", "mime"],
  ["brokerage_deal_documents", "content", "brokerage-deal-documents", "mime_type"],
  ["office_media", "bytes", "office-media", "mime"],
];
try {
  for (const [table, blob, folder, mimeColumn] of sources) {
    const { rows } = await client.query(`SELECT id, company_id, ${blob} AS body, storage_key, ${mimeColumn} AS mime FROM tenant.${table} WHERE storage_key IS NULL AND ${blob} IS NOT NULL`);
    for (const row of rows) {
      const key = `companies/${row.company_id}/${folder}/${row.id}`;
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: row.body, ContentType: row.mime || "application/octet-stream" }));
      await client.query(`UPDATE tenant.${table} SET storage_key=$1, ${blob}=NULL WHERE id=$2 AND company_id=$3`, [key, row.id, row.company_id]);
      console.log(`Migrated ${table}/${row.id}`);
    }
  }
} finally { await client.end(); }
