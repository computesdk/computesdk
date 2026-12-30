import { chromium, type Browser } from 'playwright-core';
import { launchverse } from './src/index';
import 'dotenv/config';

async function main() {
  const lv = launchverse({ apiKey: process.env.LAUNCHVERSE_API_KEY });

  // Create a new cloud Google Chrome session
  const session = await lv.session.create({
    viewport: { width: 1920, height: 1080 },
  });

  // Connect over CDP inside try/finally so the session is always destroyed on failure
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(session.connectUrl!);
    const defaultContext = browser.contexts()[0]!;
    const page = defaultContext.pages()[0]!;

    await page.goto('https://example.com/');
    const heading = await page.locator('h1').textContent();
    console.log('Heading:', heading);
  } finally {
    await browser?.close().catch(() => {});
    await session.destroy();
  }

  console.log(`Session complete: ${session.sessionId}`);
}

main().catch(console.error);
