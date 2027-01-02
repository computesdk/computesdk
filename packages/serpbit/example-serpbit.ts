import { chromium, type Browser } from 'playwright-core';
import { serpbit, type SerpbitSessionOptions } from './src/index';
import 'dotenv/config';

async function main() {
  const sb = serpbit({ apiKey: process.env.SERPBIT_API_KEY });

  // A browser with a German residential exit; country is optional (default us).
  const options: SerpbitSessionOptions = { country: 'de' };
  const session = await sb.session.create(options);
  let browser: Browser | undefined;

  try {
    browser = await chromium.connectOverCDP(session.connectUrl!);

    // Every Serpbit browser starts with a default context and an open page.
    const page = browser.contexts()[0]!.pages()[0]!;
    await page.goto('https://example.com');
    console.log('Title:', await page.title());
  } finally {
    // Clean up on its own: a failed connect still owes the provider a destroy,
    // and a failed browser.close() must not skip it either.
    await browser?.close().catch(() => {});
    await session.destroy();
  }
}

main().catch(console.error);
