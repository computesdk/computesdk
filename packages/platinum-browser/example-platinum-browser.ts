import { chromium, type Browser } from 'playwright-core';
import { platinumBrowser } from './src/index';
import 'dotenv/config';

async function main() {
  const pt = platinumBrowser({ apiKey: process.env.PLATINUM_API_KEY });

  const session = await pt.session.create({ timeout: 300, viewport: { width: 1280, height: 720 } });
  let browser: Browser | undefined;

  try {
    browser = await chromium.connectOverCDP(session.connectUrl!);

    // A browser starts with one blank page in its default context.
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('https://example.com');
    console.log(await page.title());
  } finally {
    // Clean up independently: a failed connect still owes the provider a
    // destroy, and a failed browser.close() must not skip it either.
    await browser?.close().catch(() => {});
    await session.destroy();
  }
}

main().catch(console.error);
