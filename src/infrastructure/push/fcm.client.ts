import { createSign } from "node:crypto";
import { readFile } from "node:fs/promises";

type ServiceAccount = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
};
export type PushMessage = {
  title: string;
  body: string;
  data: Record<string, string>;
};
export type PushResult = "sent" | "invalid_token" | "failed";

const b64url = (v: Buffer | string) =>
  Buffer.from(v)
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

/** Firebase Cloud Messaging (HTTP v1) with a service account: signs its own
 * OAuth token, so no Firebase SDK is needed. */
export class FcmClient {
  private token?: { value: string; expires: number };
  private constructor(private readonly account: ServiceAccount) {}

  /** The client, or null when push is not configured (no or unreadable file). */
  static async fromFile(path: string | undefined) {
    if (!path) return null;
    try {
      const a = JSON.parse(await readFile(path, "utf8")) as ServiceAccount;
      if (!a.project_id || !a.client_email || !a.private_key) return null;
      return new FcmClient(a);
    } catch {
      return null;
    }
  }

  get projectId() {
    return this.account.project_id;
  }

  private async accessToken() {
    if (this.token && this.token.expires > Date.now() + 60_000)
      return this.token.value;
    const now = Math.floor(Date.now() / 1000);
    const aud = this.account.token_uri ?? "https://oauth2.googleapis.com/token";
    const unsigned =
      b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) +
      "." +
      b64url(
        JSON.stringify({
          iss: this.account.client_email,
          scope: "https://www.googleapis.com/auth/firebase.messaging",
          aud,
          iat: now,
          exp: now + 3600,
        }),
      );
    const signature = createSign("RSA-SHA256")
      .update(unsigned)
      .sign(this.account.private_key);
    const res = await fetch(aud, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: unsigned + "." + b64url(signature),
      }),
    });
    if (!res.ok) throw new Error("FCM auth failed: " + res.status);
    const data = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };
    this.token = {
      value: data.access_token,
      expires: Date.now() + data.expires_in * 1000,
    };
    return data.access_token;
  }

  async send(deviceToken: string, m: PushMessage): Promise<PushResult> {
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + (await this.accessToken()),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token: deviceToken,
            notification: { title: m.title, body: m.body },
            data: m.data,
            android: {
              priority: "high",
              notification: { channel_id: "mujez_default", sound: "default" },
            },
            apns: { payload: { aps: { sound: "default" } } },
          },
        }),
      },
    );
    if (res.ok) return "sent";
    const err = (await res.json().catch(() => ({}))) as {
      error?: { status?: string; details?: Array<{ errorCode?: string }> };
    };
    const code =
      err.error?.details?.find((d) => d.errorCode)?.errorCode ??
      err.error?.status;
    // The app was removed or the token rotated: forget the device.
    if (
      res.status === 404 ||
      code === "UNREGISTERED" ||
      code === "INVALID_ARGUMENT"
    )
      return "invalid_token";
    return "failed";
  }
}
