import { chromium, type Browser } from 'playwright-core';
import { cloudbrowser } from './src/index';

async function main() {
  const provider = cloudbrowser({});
  const session = await provider.session.create();
  let browser: Browser | undefined;
  try {
    browser = await chromium.connectOverCDP(await provider.getConnectUrl(session.sessionId));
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

main().catch(() => {
  console.error('The Cloudbrowser example failed. Check API access and browser availability.');
  process.exitCode = 1;
});
