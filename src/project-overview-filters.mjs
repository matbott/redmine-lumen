import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';

// Run against an isolated Redmine 7 project with Lumen enabled and at least one issue.
const { REDMINE_URL, REDMINE_LOGIN, REDMINE_PASSWORD, REDMINE_PROJECT,
  REDMINE_EXPECT_STALLED, REDMINE_EXPECT_OVERDUE_PREVIEW, REDMINE_EXPECT_AVERAGE_CLOSE, REDMINE_OTHER_PROJECT,
  LUMEN_THEME_SCRIPT, LUMEN_COLOR_SCHEME, LUMEN_DARK_MODE, BROWSER_EXECUTABLE } = process.env;
assert(REDMINE_URL && REDMINE_LOGIN && REDMINE_PASSWORD && REDMINE_PROJECT,
  'Set REDMINE_URL, REDMINE_LOGIN, REDMINE_PASSWORD and REDMINE_PROJECT');

const browser = await puppeteer.launch({ executablePath: BROWSER_EXECUTABLE || '/usr/bin/google-chrome' });
try {
  const page = await browser.newPage();
  const projectUrl = new URL(`/projects/${encodeURIComponent(REDMINE_PROJECT)}`, REDMINE_URL);
  const issueList = `${projectUrl.href}/issues`;
  const stalled = '#vz-op-stalled';

  if (LUMEN_COLOR_SCHEME) {
    await page.evaluateOnNewDocument((scheme, dark) => {
      localStorage.setItem('rm-scheme', scheme);
      localStorage.setItem('rm-dark', dark === '1' ? '1' : '0');
    }, LUMEN_COLOR_SCHEME, LUMEN_DARK_MODE);
  }
  if (LUMEN_THEME_SCRIPT) {
    const script = await readFile(LUMEN_THEME_SCRIPT, 'utf8');
    await page.setRequestInterception(true);
    page.on('request', request => {
      const url = new URL(request.url());
      return url.origin === projectUrl.origin && /\/themes\/redmine-lumen\/theme(?:-[^/]+)?\.js$/.test(url.pathname)
        ? request.respond({ contentType: 'application/javascript', body: script })
        : request.continue();
    });
  }

  await page.goto(new URL('/login', REDMINE_URL).href);
  await page.type('#username', REDMINE_LOGIN);
  await page.type('#password', REDMINE_PASSWORD);
  await Promise.all([page.waitForNavigation(), page.click('#login-submit')]);

  async function visit(url) {
    const response = await page.goto(url, { waitUntil: 'networkidle0' });
    assert(response?.ok(), `Could not open ${url}`);
  }

  async function queryState() {
    const query = await page.$('#query_form');
    assert(query, 'Ticket list and filter form must be visible after sign-in');
    return query.evaluate(form => [...form.querySelectorAll('#filters input[type="checkbox"]:checked')]
      .map(checkbox => [checkbox.id, form.querySelector(`#${checkbox.id.replace('cb_', 'operators_')}`).value]));
  }

  const openOnly = [['cb_status_id', 'o']];
  await visit(`${issueList}?set_filter=1`);
  assert.deepEqual(await queryState(), openOnly);

  await visit(projectUrl.href);
  if (LUMEN_COLOR_SCHEME) {
    const appearance = await page.$eval('html', root => ({
      scheme: root.dataset.scheme, dark: root.classList.contains('dark-mode')
    }));
    assert.deepEqual(appearance, { scheme: LUMEN_COLOR_SCHEME, dark: LUMEN_DARK_MODE === '1' });
  }
  await page.waitForFunction(selector => /^\d+$/.test(document.querySelector(`${selector} b`)?.textContent.trim()), {}, stalled);
  const stalledCount = await page.$eval(`${stalled} b`, element => element.textContent.trim());
  const overduePreview = await page.$$eval('#vz-attn-late li', rows => rows.length);
  const averageClose = await page.$eval('#vz-op-mttr b', element => element.textContent.trim());
  await visit(issueList);
  assert.deepEqual(await queryState(), openOnly, 'Opening the overview changed the default ticket filter');
  if (REDMINE_EXPECT_STALLED !== undefined) {
    assert.equal(stalledCount, REDMINE_EXPECT_STALLED, 'Stalled count must include all CSV batches');
  }
  if (REDMINE_EXPECT_OVERDUE_PREVIEW !== undefined) {
    assert.equal(overduePreview, Number(REDMINE_EXPECT_OVERDUE_PREVIEW), 'Overdue preview must cross the CSV export limit');
  }
  if (REDMINE_EXPECT_AVERAGE_CLOSE !== undefined) {
    assert.equal(averageClose, REDMINE_EXPECT_AVERAGE_CLOSE, 'Average closing time must include all CSV batches');
  }
  if (REDMINE_OTHER_PROJECT) {
    await visit(new URL(`/projects/${encodeURIComponent(REDMINE_OTHER_PROJECT)}/issues`, REDMINE_URL).href);
    await visit(projectUrl.href);
    await visit(issueList);
    assert.deepEqual(await queryState(), openOnly, 'Opening the overview after switching projects changed the ticket filter');
  }

  await visit(projectUrl.href);
  await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click(stalled)]);
  const deliberatelyFiltered = [['cb_status_id', 'o'], ['cb_updated_on', '<=']];
  assert.deepEqual(await queryState(), deliberatelyFiltered, 'Clicking Stalled must still apply its filter');
  await visit(projectUrl.href);
  await visit(issueList);
  assert.deepEqual(await queryState(), deliberatelyFiltered, 'Opening the overview erased a deliberately applied filter');
  console.log('Project overview preserves open and explicitly filtered ticket views');
} finally {
  await browser.close();
}
