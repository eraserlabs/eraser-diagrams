import { test, expect } from '@playwright/test';
import { buildPayload, runPayload } from './support/payload.js';

for (const tag of ['Group', 'Lane', 'Pool']) {
  test(`${tag}: authored paint, typography, border width and corners`, async ({ page }) => {
    const { payload, result } = await buildPayload({
      entities: [
        {
          tag,
          id: 'g',
          x: 0,
          y: 0,
          width: 300,
          height: 180,
          color: 'blue',
          bgColor: '#ffeecc',
          borderColor: '#cc2244',
          borderWidth: 4,
          cornerRadius: [0, 8, 16, 24],
          styleMode: 'plain',
          title: {
            text: 'Title',
            color: '#228844',
            bgColor: '#ddeeff',
            fontSize: 24,
            typeface: 'mono',
            width: 'full',
            border: true,
            hAlign: 'right',
            icon: 'lucide-server',
            iconProps: { color: '#6622aa', size: 'xl' },
          },
        },
      ],
      connections: [],
    });
    expect(result.ok, JSON.stringify(result.errors)).toBe(true);
    await runPayload(page, payload);
    const root = page.locator('.er-grouplike');
    await expect(root).toHaveCSS('background-color', 'rgb(255, 238, 204)');
    await expect(root).toHaveCSS('border-top-color', 'rgb(204, 34, 68)');
    await expect(root.locator('header')).toHaveCSS('color', 'rgb(34, 136, 68)');
    await expect(root.locator('header')).toHaveCSS('background-color', 'rgb(221, 238, 255)');
    await expect(root.locator('header')).toHaveCSS('font-size', '24px');
    await expect(root.locator('.er-grouplike__title-icon')).toHaveCSS('color', 'rgb(102, 34, 170)');
    await expect(root.locator('.er-grouplike__title-icon')).toHaveCSS('width', '32px');
    await expect(root).toHaveCSS('border-top-width', '4px');
    await expect(root).toHaveCSS('border-radius', '0px 8px 16px 24px');
  });
}

for (const tag of ['Group', 'Lane', 'Pool']) {
  test(`${tag}: border and title style matrix`, async ({ page }, testInfo) => {
    const entities = [];
    for (const [i, styleMode] of ['plain', 'shadow', 'watercolor'].entries()) {
      for (const [j, borderStyle] of ['solid', 'dashed', 'dotted'].entries()) {
        for (const [k, width] of ['snug', 'full', 'none'].entries()) {
          entities.push({
            tag,
            id: `g${i}${j}${k}`,
            x: j * 280,
            y: (i * 3 + k) * 130,
            width: 250,
            height: 110,
            color: 'blue',
            styleMode,
            borderStyle,
            title: {
              text: `${styleMode} ${borderStyle} ${width}`,
              width,
              color: '#228844',
              border: true,
            },
          });
        }
      }
    }
    const { payload, result } = await buildPayload({ entities, connections: [] });
    expect(result.ok, JSON.stringify(result.errors)).toBe(true);
    await runPayload(page, payload);
    for (const entity of entities) {
      const root = page.locator(`[data-mdp-id="${entity.id}"] .er-grouplike`);
      const header = root.locator('header');
      await expect(header).toHaveCSS('color', 'rgb(34, 136, 68)');
      const css = await root.evaluate((el) => {
        const body = getComputedStyle(el);
        const overlay = getComputedStyle(el, '::after');
        const title = getComputedStyle(el.querySelector('header')!);
        const stroke = getComputedStyle(el.querySelector('.er-grouplike__stroke')!);
        return {
          shadow: body.boxShadow,
          overlay: overlay.content,
          stroke: stroke.display,
          strokeFilter: stroke.filter,
          background: title.backgroundColor,
          titleBorder: [
            title.borderTopWidth,
            title.borderRightWidth,
            title.borderBottomWidth,
            title.borderLeftWidth,
          ],
        };
      });
      if (entity.borderStyle === 'solid') {
        expect(css.stroke).toBe('none');
        expect(css.shadow === 'none').toBe(entity.styleMode !== 'shadow');
      } else {
        expect(css.stroke).toBe('block');
        expect(css.shadow).toBe('none');
        expect(css.overlay).toBe('none');
        await expect(root.locator(`.er-grouplike__dash--${entity.borderStyle}`)).toHaveCSS(
          'display',
          'block',
        );
        if (entity.styleMode === 'watercolor') {
          expect(css.strokeFilter).toContain('blur');
        }
      }
      if (entity.title.width === 'none') {
        expect(css.background).toBe('rgba(0, 0, 0, 0)');
        expect(css.titleBorder).toEqual(['0px', '0px', '0px', '0px']);
      } else if (entity.title.width === 'snug') {
        expect(css.titleBorder).toEqual(['1px', '1px', '1px', '1px']);
      } else {
        // a full Pool or Lane band has its header line whatever its `border`
        expect(css.titleBorder).toEqual(['0px', '0px', tag === 'Group' ? '1px' : '0px', '0px']);
      }
    }
    await testInfo.attach(`${tag}-styles`, {
      body: await page.locator('#eraser-scene').screenshot(),
      contentType: 'image/png',
    });
  });

  test(`${tag}: custom borders, transparency, and title switches`, async ({ page }) => {
    for (const styleMode of ['plain', 'shadow', 'watercolor']) {
      const { payload } = await buildPayload({
        entities: ['solid', 'dashed', 'dotted'].map((borderStyle, i) => ({
          tag,
          id: `g${i}`,
          x: i * 250,
          y: 0,
          width: 220,
          height: 160,
          styleMode,
          borderStyle,
          color: 'blue',
          bgColor: 'transparent',
          borderColor: '#cc2244',
          borderWidth: i === 0 ? 0 : 4,
          cornerRadius: i === 0 ? 'sharp' : i === 1 ? 'round' : [0, 8, 16, 24],
          title: { text: 'Title', width: 'full', border: false, hAlign: 'left' },
        })),
        connections: [],
      });
      await runPayload(page, payload);
      for (let i = 0; i < 3; i++) {
        const root = page.locator(`[data-mdp-id="g${i}"] .er-grouplike`);
        await expect(root).toHaveCSS('border-top-width', i === 0 ? '0px' : '4px');
        await expect(root).toHaveCSS('border-radius', ['0px', '6px', '0px 8px 16px 24px'][i]!);
        await expect(root).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(root).toHaveCSS('box-shadow', 'none');
        await expect(root.locator('.er-grouplike__stroke')).toHaveCSS('display', 'none');
        await expect(root.locator('header')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(root.locator('header')).toHaveCSS('border-right-width', '0px');
        await expect(root.locator('header')).toHaveCSS('border-bottom-width', '0px');
        const overlay = await root.evaluate((el) => {
          const css = getComputedStyle(el, '::after');
          return { width: css.borderTopWidth, style: css.borderTopStyle };
        });
        if (styleMode === 'watercolor') {
          expect(overlay).toEqual({
            width: i === 0 ? '0px' : '4px',
            style: ['solid', 'dashed', 'dotted'][i],
          });
        }
      }
    }
  });

  test(`${tag}: title alignment, typefaces, icon sizes, and badge overrides`, async ({ page }) => {
    const entities = ['snug', 'full', 'none'].flatMap((width, row) =>
      ['left', 'center', 'right'].map((hAlign, col) => ({
        tag,
        id: `g${row}${col}`,
        x: col * 320,
        y: row * 200,
        width: 300,
        height: 180,
        styleMode: 'plain',
        title: {
          text: 'Title',
          width,
          hAlign,
          typeface: ['clean', 'rough', 'mono'][col]!,
          icon: 'lucide-server',
          iconProps: { size: ['sm', 'md', 'lg'][col]! },
        },
        badge: {
          text: '**3**',
          color: '#ff0000',
          bgColor: '#00ff00',
          fontSize: 18,
          padding: 7,
          shape: 'circle',
          placement: 'bottom-left',
        },
      })),
    );
    const { payload } = await buildPayload({ entities, connections: [] });
    // Distinct system faces make inheritance observable without external font loading.
    payload.baseCss +=
      ':root { --font-clean: Arial; --font-rough: Georgia; --font-mono: monospace; }';
    await runPayload(page, payload);
    for (const entity of entities) {
      const root = page.locator(`[data-mdp-id="${entity.id}"] .er-grouplike`);
      await expect(root.locator('.er-grouplike__title-text')).toHaveCSS(
        'font-family',
        { clean: 'Arial', rough: 'Georgia', mono: 'monospace' }[entity.title.typeface]!,
      );
      await expect(root.locator('.er-grouplike__title-icon')).toHaveCSS(
        'width',
        { sm: '12px', md: '15px', lg: '22px' }[entity.title.iconProps.size]!,
      );
      const body = (await root.boundingBox())!;
      const ink = (await root.locator('.er-grouplike__title-text').boundingBox())!;
      const fraction =
        tag === 'Group'
          ? (ink.x + ink.width / 2 - body.x) / body.width
          : 1 - (ink.y + ink.height / 2 - body.y) / body.height;
      if (entity.title.hAlign === 'left') {
        expect(fraction).toBeLessThan(0.35);
      }
      if (entity.title.hAlign === 'right') {
        expect(fraction).toBeGreaterThan(0.65);
      }
      if (entity.title.hAlign === 'center') {
        expect(fraction).toBeGreaterThan(0.4);
      }
      if (entity.title.hAlign === 'center') {
        expect(fraction).toBeLessThan(0.6);
      }
      const badge = root.locator('[data-tpl="Badge"]');
      await expect(badge).toHaveCSS('color', 'rgb(255, 0, 0)');
      await expect(badge).toHaveCSS('background-color', 'rgb(0, 255, 0)');
      await expect(badge).toHaveCSS('padding', '7px');
      await expect(badge).toHaveCSS('font-size', '18px');
      await expect(badge).toHaveCSS('border-radius', '999px');
      expect((await badge.boundingBox())!.y).toBeGreaterThan(body.y + body.height - 30);
    }
  });
}

for (const tag of ['Group', 'Lane', 'Pool']) {
  test(`${tag}: body paint outranks identity in the title surface`, async ({ page }) => {
    for (const styleMode of ['plain', 'shadow', 'watercolor']) {
      for (const bgColor of ['#ffeecc', 'transparent', 'none', '#ffffff']) {
        const { payload } = await buildPayload({
          entities: [false, true].map((identity, i) => ({
            tag,
            id: `g${i}`,
            x: i * 260,
            y: 0,
            width: 240,
            height: 120,
            styleMode,
            ...(identity ? { color: 'blue' } : {}),
            bgColor,
            title: { text: 'Title', width: 'full', border: true },
          })),
          connections: [],
        });
        await runPayload(page, payload);
        const paints = await page
          .locator('.er-grouplike__title')
          .evaluateAll((elements) => elements.map((el) => getComputedStyle(el).backgroundColor));
        expect(paints[1]).toBe(paints[0]);
      }
    }
  });
}

for (const tag of ['Group', 'Lane', 'Pool']) {
  test(`${tag}: watercolor titles preserve plain container geometry`, async ({ page }) => {
    for (const width of ['snug', 'full', 'none']) {
      const sizes = [];
      for (const styleMode of ['plain', 'watercolor']) {
        const { payload } = await buildPayload({
          entities: [
            {
              tag,
              id: 'g',
              x: 0,
              y: 0,
              width: 250,
              height: 110,
              color: 'blue',
              styleMode,
              title: { text: 'Title', width, border: true },
            },
          ],
          connections: [],
        });
        const result = await runPayload(page, payload);
        sizes.push({ body: result.measures[0]!.body, title: result.measures[0]!.parts['title'] });
        if (tag !== 'Group') {
          await expect(page.locator('header')).toHaveCSS('position', 'absolute');
        }
      }
      expect(sizes[1]).toEqual(sizes[0]);
    }
  });
}

for (const tag of ['Lane', 'Pool'] as const) {
  test(`${tag}: orientation vertical places the title band horizontally along the top edge`, async ({
    page,
  }) => {
    const { payload, result } = await buildPayload({
      entities: [
        {
          tag,
          id: 'horiz',
          x: 0,
          y: 0,
          width: 300,
          height: 180,
          color: 'blue',
          title: { text: 'Sales' },
        },
        {
          tag,
          id: 'vert',
          x: 340,
          y: 0,
          width: 240,
          height: 300,
          color: 'blue',
          orientation: 'vertical',
          title: { text: 'Sales' },
        },
      ],
      connections: [],
    });
    expect(result.ok, JSON.stringify(result.errors)).toBe(true);
    await runPayload(page, payload);
    const hBody = (await page.locator('[data-mdp-id="horiz"] .er-grouplike').boundingBox())!;
    const hHeader = page.locator('[data-mdp-id="horiz"] header');
    const hTitle = (await hHeader.boundingBox())!;

    // Default (horizontal): left vertical sidebar spanning container height.
    expect(Math.abs(hTitle.height - (hBody.height - 2))).toBeLessThanOrEqual(2);
    expect(hTitle.width).toBeLessThan(60);
    await expect(hHeader).toHaveCSS('writing-mode', 'sideways-lr');
    await expect(hHeader).toHaveCSS('border-right-width', '0px');
    await expect(hHeader).toHaveCSS(
      'background-color',
      tag === 'Pool' ? 'rgb(40, 102, 196)' : 'rgba(0, 0, 0, 0)',
    );
    // Defaults: a Pool's 2px frame round its lanes and its name at the top of its band; a Lane's square corners.
    await expect(page.locator('[data-mdp-id="horiz"] .er-grouplike')).toHaveCSS(
      'border-top-width',
      tag === 'Pool' ? '2px' : '0px',
    );
    await expect(hHeader).toHaveCSS('justify-content', tag === 'Pool' ? 'flex-end' : 'center');
    if (tag === 'Lane') {
      await expect(page.locator('[data-mdp-id="horiz"] .er-grouplike')).toHaveCSS(
        'border-top-left-radius',
        '0px',
      );
    }
    await expect(hHeader).toHaveCSS('border-bottom-width', '0px');

    const vBody = (await page.locator('[data-mdp-id="vert"] .er-grouplike').boundingBox())!;
    const vHeader = page.locator('[data-mdp-id="vert"] header');
    const vTitle = (await vHeader.boundingBox())!;

    // orientation: 'vertical': top horizontal header band spanning container width.
    expect(Math.abs(vTitle.width - (vBody.width - 2))).toBeLessThanOrEqual(2);
    expect(vTitle.height).toBeLessThan(60);
    await expect(vHeader).toHaveCSS('writing-mode', 'horizontal-tb');
    await expect(vHeader).toHaveCSS('border-bottom-width', '0px');
    await expect(vHeader).toHaveCSS('border-right-width', '0px');
    await expect(vHeader).toHaveCSS('justify-content', 'center');
  });
}

test('pools divide their own lanes in spatial order and leave the outer edges open', async ({
  page,
}) => {
  const pool = (id: string, x: number, orientation = 'horizontal') => ({
    tag: 'Pool',
    id,
    x,
    y: 20,
    width: 280,
    height: 240,
    orientation,
    title: { text: id },
  });
  const lane = (
    id: string,
    containerId: string,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => ({
    tag: 'Lane',
    id,
    containerId,
    x,
    y,
    width,
    height,
  });
  const { payload } = await buildPayload({
    entities: [
      pool('rows', 20),
      pool('columns', 340, 'vertical'),
      pool('single', 660),
      lane('last', 'rows', 60, 180, 240, 80),
      lane('right', 'columns', 480, 60, 140, 200),
      lane('only', 'single', 700, 20, 240, 240),
      lane('middle', 'rows', 60, 100, 240, 80),
      lane('left', 'columns', 340, 60, 140, 200),
      lane('first', 'rows', 60, 20, 240, 80),
    ],
    connections: [],
  });
  await runPayload(page, payload);
  const dividers = (id: string) =>
    page.locator(`[data-mdp-id="${id}"] [data-part="lane-dividers"]`);
  // the dashes start at the line after the pool's name
  const headerLine = (id: string) =>
    page.locator(`[data-mdp-id="${id}"] [data-part="header-line"]`).getAttribute('d');
  const [, left] = /^M([\d.]+) 0L/.exec((await headerLine('rows'))!)!;
  const [, top] = /^M0 ([\d.]+)L/.exec((await headerLine('columns'))!)!;
  await expect(dividers('rows')).toHaveAttribute('d', `M${left} 80L280 80 M${left} 160L280 160`);
  await expect(dividers('columns')).toHaveAttribute('d', `M140 ${top}L140 240`);
  await expect(dividers('single')).toHaveAttribute('d', '');
});

test('rules off pool and lane names at their drawn header bands', async ({ page }) => {
  const box = (tag: string, id: string, x: number, y: number, width: number, height: number) => ({
    tag,
    id,
    x,
    y,
    width,
    height,
    title: { text: id },
  });
  const { payload } = await buildPayload({
    entities: [
      { ...box('Pool', 'pool', 20, 20, 400, 240), borderColor: '#336699' },
      { ...box('Lane', 'filled', 62, 20, 358, 120), containerId: 'pool', bgColor: '#ffeecc' },
      {
        ...box('Lane', 'large', 62, 140, 358, 120),
        containerId: 'pool',
        title: { text: 'large', fontSize: 24 },
      },
      { ...box('Pool', 'empty', 460, 20, 300, 120) },
      { ...box('Lane', 'lone', 460, 160, 300, 100), color: '#aa3300' },
      { ...box('Pool', 'columns', 20, 300, 400, 240), orientation: 'vertical' },
      {
        ...box('Lane', 'left', 20, 342, 200, 198),
        containerId: 'columns',
        orientation: 'vertical',
      },
      {
        ...box('Lane', 'right', 220, 342, 200, 198),
        containerId: 'columns',
        orientation: 'vertical',
      },
    ],
    connections: [],
  });
  await runPayload(page, payload);
  const drawn = (id: string) =>
    page.locator(`[data-mdp-id="${id}"]`).evaluate((host) => {
      const origin = host.getBoundingClientRect();
      const band = host.querySelector('[data-part="title"]')!.getBoundingClientRect();
      const path = host.querySelector('[data-part="header-line"]')!;
      const line = path.getBoundingClientRect();
      return {
        band: [band.right - origin.left, band.bottom - origin.top],
        line: [line.left, line.top, line.right, line.bottom].map(
          (at, i) => at - (i % 2 ? origin.top : origin.left),
        ),
        stroke: getComputedStyle(path).stroke,
      };
    });

  const pool = await drawn('pool');
  expect(pool.line).toEqual([pool.band[0], 0, pool.band[0], 240]);
  expect(pool.stroke).toBe('rgb(51, 102, 153)');
  // both lanes rule at the deeper of their names, in the pool's color
  const large = await drawn('large');
  const filled = await drawn('filled');
  expect(large.band[0]).toBeGreaterThan(filled.band[0]!);
  expect(large.line).toEqual([large.band[0], 0, large.band[0], 120]);
  expect(filled.line).toEqual(large.line);
  expect([large.stroke, filled.stroke]).toEqual([pool.stroke, pool.stroke]);

  const empty = await drawn('empty');
  expect(empty.line).toEqual([empty.band[0], 0, empty.band[0], 120]);
  const lone = await drawn('lone');
  expect(lone.line).toEqual([lone.band[0], 0, lone.band[0], 100]);
  expect(lone.stroke).toBe('rgb(170, 51, 0)');

  const columns = await drawn('columns');
  expect(columns.line).toEqual([0, columns.band[1], 400, columns.band[1]]);
  const left = await drawn('left');
  expect(left.line).toEqual([0, left.band[1], 200, left.band[1]]);
  expect((await drawn('right')).line).toEqual(left.line);
});
