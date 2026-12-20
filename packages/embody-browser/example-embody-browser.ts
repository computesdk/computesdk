import { chromium, type Browser } from 'playwright-core';
import { embodyBrowser } from './src/index';
import 'dotenv/config';

async function main() {
  const embody = embodyBrowser({
    username: process.env.LT_USERNAME,
    accessKey: process.env.LT_ACCESS_KEY,
  });

  const session = await embody.session.create();
  let browser: Browser | undefined;

  try {
    // When every warm browser is taken the connection waits in a queue, so
    // allow more than Playwright's 30 s default.
    browser = await chromium.connectOverCDP(session.connectUrl!, { timeout: 120_000 });

    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto('https://example.com');
    console.log(await page.title());
  } finally {
    // Closing the connection ends the session and its billing. Clean up
    // independently so a failed close still drops the local record.
    await browser?.close().catch(() => {});
    await session.destroy();
  }
}

// The connect URL carries credentials and a connect error can echo it, so
// report only the message's first line.
main().catch((err: unknown) => {
  console.error(String(err instanceof Error ? err.message : err).split('\n')[0].replace(/\/\/[^@/]+@/g, '//***@'));
  process.exitCode = 1;
});
