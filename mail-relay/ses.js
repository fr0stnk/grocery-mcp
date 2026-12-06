import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

const quiet = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };

export function createSesSender({
  region, credentials,
  requestHandler = { connectionTimeout: 1500, requestTimeout: 5000, httpsAgent: { maxSockets: 8, rejectUnauthorized: true } },
}) {
  if (!credentials?.accessKeyId || !credentials?.secretAccessKey) throw new Error('Explicit SES credentials are required');
  const client = new SESv2Client({
    region, credentials: { ...credentials }, requestHandler, endpoint: `https://email.${region}.amazonaws.com`,
    maxAttempts: 1, retryMode: 'standard', useFipsEndpoint: false, useDualstackEndpoint: false, logger: quiet,
  });
  return {
    async send(message, abortSignal) {
      const { MessageId } = await client.send(new SendEmailCommand({
        FromEmailAddress: message.from,
        Destination: { ToAddresses: [message.to] },
        Content: { Simple: {
          Subject: { Data: message.subject, Charset: 'UTF-8' },
          Body: {
            Text: { Data: message.text, Charset: 'UTF-8' },
            ...(message.html && { Html: { Data: message.html, Charset: 'UTF-8' } }),
          },
        } },
      }), { abortSignal });
      if (typeof MessageId !== 'string' || !MessageId) throw new Error('SES did not confirm acceptance');
    },
    close: () => client.destroy(),
  };
}
