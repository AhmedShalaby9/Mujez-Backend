# Delete a deal attachment

`POST /api/v1/brokerage/deals/{dealId}/documents/{documentId}/delete`

Session authentication and `leads.manage` are required. Only Company Admin
and primary/additional Sales Admin roles can use this operation. The company
and visible deal are resolved from the authenticated session.

Request: `{ "version": 2 }` (current nonnegative integer deal version).
Response (201): `{ "deleted": true, "version": 3 }`.

403: role/permission not allowed. 404: deal or attachment not in the visible
company/deal. 409: stale version; refresh before retrying. Validation errors
reject missing or invalid versions. The attachment is removed, the deal version
increments, and an audit event records the actor and file identity. Approval and
financial entries are preserved; this operation does not change commercial terms.
Stored R2 content is removed after committing the metadata/audit transaction.

Web and mobile ask for confirmation, send the loaded version, and reload the
deal after success. They do not show Delete to other roles.

Verification: `npm run build && node --test tests/brokerage-deals.test.mjs`.
