// P14: Automated accessibility audit for the control-room UI.
//
// Runs axe-core against both popup.html and options.html after rendering.
// Catches contrast failures, missing ARIA labels, and focus-management
// regressions before they ship to users who rely on assistive tech.
//
// The audit is scoped with `runOnly` to the rules AGENTS.md §5 prescribes.
// Without that scope axe also runs its structural landmark rules
// (`region`, `landmark-one-main`), which fire on every card inside the popup
// and turn a style regression into a flood of unrelated failures.
//
// GATE-08: the options audit scanned only whichever panel happened to be
// visible. The page is a seven-panel control room and six of them were never
// audited - a contrast or labelling failure in Identity or Sites shipped green.
// Every `[data-panel]` button is now clicked, its panel is confirmed active, and
// the panel is audited on its own. The two fixed `waitForTimeout` calls are gone
// as well: a sleep is both slower than a wait and blind to the case it is meant
// to cover (the DOM settling later than the timer).
//
// Requires: axe-playwright, axe-core
// Run with: npx playwright test --project=chromium-extension tests/e2e/a11y.spec.ts
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { injectAxe } from 'axe-playwright';

// Rule ids must exist in the installed axe-core: `runOnly.values` throws on an
// unknown id (there is no `aria-label` rule — accessible names are covered by
// the per-widget `*-name` rules).
const RULES = [
  'color-contrast',
  'aria-input-field-name',
  'aria-toggle-field-name',
  'aria-command-name',
  'button-name',
  'link-name',
  'aria-required-attr',
  'aria-required-children',
  'aria-required-parent',
  'aria-roles',
  'aria-allowed-attr',
  'aria-valid-attr',
  'aria-valid-attr-value',
  'image-alt',
  'label',
  // R3-20 (WCAG 2.5.3, Label in Name): four shipped controls named themselves
  // only in `aria-label`, so the words on the button ("Rotate this site",
  // "Pause 1h", "Restore defaults", "Pull settings from sync") were absent from
  // the accessible name and a speech-input user could not target them. The rule
  // was simply not in this list, so the gate never saw it.
  'label-content-name-mismatch',
  'focus-order-semantics',
  'scrollable-region-focusable',
];

// Runs axe on the whole document and formats the violations compactly so a CI
// log names the offending node without dumping axe's full JSON report.
async function audit(page: Page) {
  await injectAxe(page);
  const result = await page.evaluate(
    async (rules) =>
      window.axe.run(document, {
        runOnly: { type: 'rule', values: rules },
        resultTypes: ['violations'],
      }),
    RULES
  );
  return result.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    help: violation.help,
    nodes: violation.nodes.map((node) => node.target.join(' ')),
  }));
}

// The seven panels the options page renders, in nav order. Kept explicit so a
// panel that is dropped or renamed is a failing audit rather than a silently
// shorter loop.
const PANELS = [
  'overview',
  'surfaces',
  'network',
  'identity',
  'sites',
  'advanced',
  'about',
];

// The panels whose rows are rendered from loaded/seed data, with the selector
// that proves they rendered. Every other panel is static markup, so "it has
// rows" is not a signal that applies to it - the explicit assertion below is
// that the panel itself is on screen.
//
// R3-20: the Sites pane was audited against an EMPTY store, so its per-origin
// rows - the two controls this round had to rename - never existed during the
// audit. The store is seeded below and the pane now waits for its rows.
const PANELS_WITH_ROWS: Record<string, string> = {
  surfaces: '#groupSurfaces [data-key]',
  sites: '#siteList .site-item',
};

/**
 * Open one options panel and wait for it to be the active one.
 * @param page - Options page.
 * @param name - Panel id, e.g. "identity".
 * @returns Resolves once `#panel-<name>` carries `.active`.
 */
async function activatePanel(page: Page, name: string): Promise<void> {
  await page.click(`[data-panel="${name}"]`);
  // The selector wait replaces a sleep: it resolves as soon as the panel is
  // active and fails with a named selector instead of auditing a half-switched
  // page after 500 ms of hoping.
  await page.waitForSelector(`#panel-${name}.active`, { state: 'visible' });
}

/**
 * Wait until the panel that was just opened has really rendered.
 *
 * IP-59: this used to be a `waitForFunction(...).catch(() => {})` - a wait whose
 * failure was swallowed, so the audit ran on whatever the DOM happened to hold
 * and every panel still reported "no violations". The wait now applies only to
 * the panel that has config-rendered rows (and its timeout is passed as the
 * OPTIONS argument, not as the page-function argument, where it was ignored);
 * every other panel gets an explicit assertion that it is on screen.
 * @param page - Options page.
 * @param name - Panel id, e.g. "identity".
 * @returns Resolves once the panel is auditable.
 */
async function waitForRenderedPanel(page: Page, name: string): Promise<void> {
  const rowSelector = PANELS_WITH_ROWS[name];
  if (rowSelector) {
    await page.waitForFunction(
      (selector) => document.querySelectorAll(selector).length > 0,
      rowSelector,
      { timeout: 10000 }
    );
    return;
  }
  await expect(page.locator(`#panel-${name}`)).toBeVisible();
}

test.describe('Accessibility audit', () => {
  test('popup.html has no a11y violations', async ({ page, extensionId }) => {
    await page.goto(`chrome-extension://${extensionId}/popup/popup.html`);
    // Wait for the dynamic DOM (module chips, hero score, site toggle) to be
    // rendered rather than for a fixed 500 ms.
    await page.waitForSelector('#siteToggle', { state: 'attached' });
    await page.waitForSelector('#moduleGrid > *', { state: 'attached' });
    const violations = await audit(page);
    expect(JSON.stringify(violations, null, 2)).toBe('[]');
  });

  test('options.html audits every panel, not only the visible one', async ({
    page,
    extensionId,
  }) => {
    await page.goto(`chrome-extension://${extensionId}/options/options.html`);
    // The nav is static markup, so its presence is the signal that the page
    // parsed; the panels' contents are rendered from the loaded config, which
    // the per-panel selector waits below cover.
    await page.waitForSelector('[data-panel="overview"]', {
      state: 'attached',
    });
    // R3-20: seed the two per-origin shapes the Sites pane renders rows from -
    // a pause and an override-only entry - so the audit sees the controls the
    // Label-in-Name rule applies to, then reload so the pane renders them.
    await page.evaluate(async () => {
      await chrome.storage.local.set({
        ss_site_settings: {
          'https://paused.a11y.test': {
            enabled: false,
            reason: 'Paused for the audit',
          },
          'https://override.a11y.test': {
            persona: 'mac',
            rotationHours: 6,
            lastRotation: new Date().toISOString(),
          },
        },
      });
    });
    await page.reload();
    await page.waitForSelector('[data-panel="overview"]', {
      state: 'attached',
    });
    const navPanels = await page.$$eval('[data-panel]', (nodes) =>
      nodes.map((node) => node.getAttribute('data-panel'))
    );
    expect(navPanels).toEqual(PANELS);

    for (const name of PANELS) {
      await activatePanel(page, name);
      await waitForRenderedPanel(page, name);
      const violations = await audit(page);
      expect(
        JSON.stringify(violations, null, 2),
        `panel "${name}" has accessibility violations`
      ).toBe('[]');
    }
  });
});
