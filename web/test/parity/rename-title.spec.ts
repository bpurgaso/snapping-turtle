import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * Rename (E13, PLAN.md §7) through the real editor under the production CSP:
 * the Rename action opens a small form prefilled with the stored title, a
 * save lands in the header, the tab title and the image's alt text without a
 * reload, a reload and an anonymous viewer see the same, a hostile title
 * stays text, clearing falls back to the source host, Escape cancels, and a
 * tab left on a rotated-away link fails safe.
 *
 * Requires DATABASE_URL (the webServer seeds the e2e-owner account).
 */
const hasDb = !!process.env['DATABASE_URL'];
const OWNER = { username: 'e2e-owner', password: 'e2e-owner-password-not-real-1' };

function watch(page: Page) {
  const violations: string[] = [];
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
    if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  return { violations, errors };
}

async function seed(page: Page, context: BrowserContext, name: string) {
  const login = await context.request.post('/api/v1/auth/login', { data: OWNER });
  expect(login.status()).toBe(200);
  const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
  const tokenRes = await context.request.post('/api/v1/tokens', {
    data: { name },
    headers: { 'x-csrf-token': csrf },
  });
  const token = ((await tokenRes.json()) as { token: string }).token;
  await page.goto('/');
  const dataUrl = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 200;
    const g = c.getContext('2d')!;
    g.fillStyle = '#dbe4ff';
    g.fillRect(0, 0, 320, 200);
    return c.toDataURL('image/png');
  });
  const png = Buffer.from(dataUrl.split(',')[1]!, 'base64');
  const upload = await context.request.post('/api/v1/captures', {
    headers: { authorization: `Bearer ${token}` },
    multipart: {
      image: { name: 'shot.png', mimeType: 'image/png', buffer: png },
      sourceUrl: `https://example.com/${name}`,
      title: name,
    },
  });
  expect(upload.status()).toBe(201);
  const { pageUrl } = (await upload.json()) as { pageUrl: string };
  return { pageUrl, path: new URL(pageUrl).pathname, csrf };
}

test.describe('rename capture (E13)', () => {
  test.skip(!hasDb, 'requires DATABASE_URL for a seeded server');

  test('rename → header, tab and alt follow; reload and anonymous viewers agree; hostile text stays text; clearing falls back', async ({
    page,
    context,
    browser,
  }) => {
    const { violations, errors } = watch(page);
    const { pageUrl, path } = await seed(page, context, 'e13-rename');
    await page.goto(path);
    const heading = page.locator('h1.title');
    const form = page.locator('form.rename-title');
    const input = form.getByRole('textbox', { name: 'Capture title' });
    const status = page.locator('.save-state');
    await expect(heading).toHaveText('e13-rename');
    await expect(form).toBeHidden();

    // Escape cancels: nothing is sent, nothing changes.
    await page.getByRole('button', { name: 'Rename' }).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('e13-rename');
    await input.fill('discarded');
    await input.press('Escape');
    await expect(form).toBeHidden();
    await expect(heading).toHaveText('e13-rename');

    // Enter saves. The title is hostile on purpose: it must land as text.
    const hostile = '  Q3 <img src=x onerror=alert(1)> "report"  ';
    const cleaned = 'Q3 <img src=x onerror=alert(1)> "report"';
    await page.getByRole('button', { name: 'Rename' }).click();
    await expect(input).toHaveValue('e13-rename'); // the discarded draft is gone
    await input.fill(hostile);
    await input.press('Enter');
    await expect(status).toHaveText('Title updated');
    await expect(form).toBeHidden();
    await expect(heading).toHaveText(cleaned);
    await expect(heading.locator('img')).toHaveCount(0);
    await expect(page).toHaveTitle(`${cleaned} · snapping-turtle`);

    // A reload renders the same from the server, and the form is prefilled with it.
    await page.reload();
    await expect(heading).toHaveText(cleaned);
    await expect(heading.locator('img')).toHaveCount(0);
    await page.getByRole('button', { name: 'Rename' }).click();
    await expect(input).toHaveValue(cleaned);

    // Anyone with the link sees the new title — and no rename control.
    const anon = await browser.newContext();
    const viewer = await anon.newPage();
    await viewer.goto(pageUrl);
    await expect(viewer.locator('h1.title')).toHaveText(cleaned);
    await expect(viewer.locator('meta[property="og:title"]')).toHaveAttribute('content', cleaned);
    await expect(viewer.locator('img.shot')).toHaveAttribute('alt', `Screenshot of ${cleaned}`);
    await expect(viewer.getByRole('button', { name: 'Rename' })).toHaveCount(0);
    await anon.close();

    // Clearing: the page falls back to the source host, as a reload confirms.
    await input.fill('');
    await form.getByRole('button', { name: 'Save title' }).click();
    await expect(status).toHaveText('Title updated');
    await expect(heading).toHaveText('example.com');
    await expect(page).toHaveTitle('example.com · snapping-turtle');
    await page.reload();
    await expect(heading).toHaveText('example.com');
    await page.getByRole('button', { name: 'Rename' }).click();
    await expect(input).toHaveValue('');
    await expect(input).toHaveAttribute('placeholder', 'example.com');

    expect(violations).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('typing a title never reaches the canvas shortcuts, and a tab on a rotated-away link fails safe', async ({
    page,
    context,
  }) => {
    const { violations, errors } = watch(page);
    const { path, csrf } = await seed(page, context, 'e13-stale');
    await page.goto(path);
    const viewId = path.slice('/s/'.length);

    // Draw a shape and leave it selected, then type Backspace/Delete in the form.
    const canvas = page.locator('#editor-root canvas.upper-canvas');
    const box = (await canvas.boundingBox())!;
    await page.getByRole('button', { name: 'Rectangle' }).click();
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 90, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('.save-state')).toHaveText('Saved', { timeout: 10_000 });
    await page.getByRole('button', { name: 'Rename' }).click();
    const input = page.getByRole('textbox', { name: 'Capture title' });
    await input.press('End');
    await input.press('Backspace');
    await input.press('Delete');
    await expect(input).toHaveValue('e13-stal');
    await input.press('Enter');
    await expect(page.locator('.save-state')).toHaveText('Title updated');
    const doc = (await (
      await context.request.get(`/api/v1/captures/${viewId}/annotations`)
    ).json()) as { shapes: unknown[] };
    expect(doc.shapes).toHaveLength(1);

    // Rotate from "another tab", then rename here: the dead id is reported, not retried.
    const rotated = await context.request.post(`/api/v1/captures/${viewId}/rotate`, {
      headers: { 'x-csrf-token': csrf },
    });
    expect(rotated.status()).toBe(200);
    await page.getByRole('button', { name: 'Rename' }).click();
    await input.fill('too late');
    await input.press('Enter');
    await expect(page.locator('.save-state')).toHaveText(/rotated or the capture was deleted/);
    await expect(page.locator('h1.title')).toHaveText('e13-stal');

    expect(violations).toEqual([]);
    expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
  });
});
