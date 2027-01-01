import { chromium, type Browser } from 'playwright-core';
import { browserwasp } from './src/index';
import 'dotenv/config';

async function main() {
  const bw = browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY });

  // A browser in Virginia; region is optional (it defaults to your project's).
  const session = await bw.session.create({ region: 'us-east-1' });
  let browser: Browser | undefined;

  try {
    browser = await chromium.connectOverCDP(session.connectUrl!);

    // Every browserWasp browser starts with a default context and an open page.
    const page = browser.contexts()[0]!.pages()[0]!;
    await page.goto('https://example.com');
    console.log('Title:', await page.title());
  } finally {
    // Clean up independently: a failed connect still owes the provider a destroy,
    // and a failed browser.close() must not skip it either.
    await browser?.close().catch(() => {});
    await session.destroy();
  }
}

main().catch(console.error);
