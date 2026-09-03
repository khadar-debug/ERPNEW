const { S3Client, PutObjectCommand, GetObjectCommand, CopyObjectCommand } = require('@aws-sdk/client-s3');

const REGION = process.env.AWS_REGION;
const BUCKET = process.env.S3_BUCKET_NAME;

const s3 = new S3Client({
  region: REGION,
  credentials: process.env.AWS_ACCESS_KEY_ID ? {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  } : undefined,
});

function isConfigured() {
  return Boolean(REGION && BUCKET);
}

async function uploadBuffer(key, buffer, contentType) {
  if (!isConfigured()) {
    throw new Error('S3 is not configured — set AWS_REGION, S3_BUCKET_NAME, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY in .env');
  }
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  }));
  return `https://${BUCKET}.s3.${REGION}.amazonaws.com/${key}`;
}

// Fetch an object so the server can stream it back to the browser. The bucket is
// private, so a raw object URL returns AccessDenied — callers should proxy the
// bytes through an authenticated route instead of linking to S3 directly.
async function getObject(key) {
  if (!isConfigured()) {
    throw new Error('S3 is not configured');
  }
  const out = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
  return { body: out.Body, contentType: out.ContentType, contentLength: out.ContentLength };
}

// Server-side copy of one object to a new key. Used when an assessment is copied to
// another batch: the copy gets its OWN object rather than a second database row
// pointing at the same key, so deleting the attachment from one batch cannot pull
// the file out from under the other. S3 does the copy internally, so the bytes never
// travel through this process — a 25MB video costs nothing here.
async function copyObject(srcKey, destKey) {
  if (!isConfigured()) {
    throw new Error('S3 is not configured');
  }
  // encodeURI, not encodeURIComponent: CopySource is "bucket/key" and the separator
  // (plus any slashes in the key prefix) must survive as real slashes. Escaping them
  // to %2F is accepted inconsistently and shows up as a NoSuchKey on the copy.
  await s3.send(new CopyObjectCommand({
    Bucket: BUCKET,
    CopySource: encodeURI(`${BUCKET}/${srcKey}`),
    Key: destKey,
  }));
  return `https://${BUCKET}.s3.${REGION}.amazonaws.com/${destKey}`;
}

module.exports = { uploadBuffer, isConfigured, getObject, copyObject };
