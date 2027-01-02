import puppeteer from 'puppeteer';
import { getAppConfig } from '../config/env.js';

async function main() {
  const config = getAppConfig();
  console.log('🔍 Checking headless Chromium launch via Puppeteer...');

  const launchOptions: Parameters<typeof puppeteer.launch>[0] = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  };

  if (config.chromeExecutablePath) {
    launchOptions.executablePath = config.chromeExecutablePath;
  }

  const browser = await puppeteer.launch(launchOptions);
  try {
    const version = await browser.version();
    const page = await browser.newPage();
    await page.setContent('<h1>OK</h1>');
    const text = await page.$eval('h1', (el) => el.textContent);
    console.log(`✅ Browser launched successfully: ${version}`);
    console.log(`✅ Page render check: ${text}`);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error('❌ Browser check failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
