import { chromium, type Browser } from 'playwright-core';
import { cloudbrowser } from './src/index';

async function main() {
  const provider = cloudbrowser({});
  const session = await provider.session.create();
  let browser: Browser | undefined;
  try {
    const connectUrl = session.connectUrl;
    if (!connectUrl) throw new Error('Cloudbrowser did not supply a CDP URL.');
    browser = await chromium.connectOverCDP(connectUrl);
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto('https://example.com');
    console.log(await page.title());
  } finally {
    try {
      await browser?.close();
    } finally {
      await session.destroy();
    }
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.replace(/wss?:\/\/[^\s"'<>]+/g, '[redacted CDP URL]'));
  process.exitCode = 1;
});
