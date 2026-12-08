import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Readable } from "node:stream";

export type StoredObject = { key: string; body: Buffer; contentType: string };

/** Cloudflare R2's S3-compatible object storage adapter. It is disabled when
 * credentials are absent so local/test environments retain database storage. */
export class R2Storage {
  private readonly client?: S3Client;
  private readonly bucket?: string;
  private readonly publicBase?: string;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const endpoint = env.R2_ENDPOINT;
    const accessKeyId = env.R2_ACCESS_KEY_ID;
    const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
    this.bucket = env.R2_BUCKET;
    this.publicBase = env.R2_PUBLIC_BASE_URL?.replace(/\/$/, "");
    if (endpoint && accessKeyId && secretAccessKey && this.bucket) {
      this.client = new S3Client({
        endpoint,
        region: "auto",
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
      });
    }
  }

  get enabled() {
    return !!this.client;
  }

  async put(key: string, body: Buffer, contentType: string) {
    if (!this.client || !this.bucket) return false;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
    return true;
  }

  async get(key: string) {
    if (!this.client || !this.bucket) return null;
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const body = result.Body;
    if (!body) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of body as Readable) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  async delete(key: string) {
    if (!this.client || !this.bucket) return;
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  publicUrl(key: string) {
    return this.publicBase ? `${this.publicBase}/${key}` : null;
  }
}

export const r2Storage = new R2Storage();
