const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');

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

module.exports = { uploadBuffer, isConfigured, getObject };
