import {
  poolLaneDividerPath,
  poolLaneDividers,
  type SwimlaneBox,
  swimlaneHeaderLines,
  swimlaneHeaderSize,
} from '@eraserlabs/layout/poolLaneDividers';
import type { ResolvedElement, ResolvedEntity } from '@eraserlabs/protocol';
import type { SceneLayout } from '@eraserlabs/render';
import { endpointLabelsOf, externalTextOf, portsOf, routeScene } from './route.js';
import { createFillEngine } from './fill.js';
import { injectStyles, type MountedElement, mountScene } from './mount.js';
import {
  measureIntrinsics,
  measureScene,
  type ElementMeasure,
  type MeasuredBox,
} from './measure.js';
import { applyLayout } from './apply.js';
import { registerFonts, FONTS_STYLE_ID } from './fonts.js';
import { prepareWashMasters } from './masters.js';
import {
  constrainConnectionLabels,
  deferConstrainedConnectionLabels,
  resolveTextSizedElements,
} from './textSizing.js';

export type { WireFontFace, UrlFontFace, RegisterFontsRequest } from './fonts.js';
export { readPorts, type ElementMeasure, type MeasuredBox, type MeasuredPort } from './measure.js';
export type {
  ElementFit,
  FitConstraints,
  FitPolicy,
  Overflow,
  TextRegionMeasure,
} from './textSizing.js';
export { cutLabelGap, clearLabelGap, type LabelGapOptions } from './labelGap.js';

export type { PageSetup, RunRequest } from './types.js';
import type { PageSetup, RunRequest } from './types.js';
import { templateRegistry } from './templates.js';

export interface RunResult {
  /** Natural pass-1 boxes plus final policy-sized body/role/part/ink boxes. */
  measures: ElementMeasure[];
  layout: SceneLayout;
}

/** The scene as standalone markup: laid-out DOM plus the page stylesheet that styles it. */
export interface SerializedScene {
  /** `#eraser-scene` outerHTML after apply — positioned wrappers, filled templates, inline SVGs. */
  scene: string;
  /** The injected stylesheets (font role vars + base + scoped template CSS). */
  css: string;
}

let templatesHtml: Record<string, string> | undefined;
let washMaster: string | undefined;

function setup(config: PageSetup): void {
  const registry = templateRegistry(config);
  templatesHtml = registry.templates;
  washMaster = config.washMaster;
  injectStyles(registry.css);
}

/**
 * fill → max-content measure → resolve entity text policies → measure → provisional route →
 * constrain route-bound labels → final route → apply.
 */
async function run(request: RunRequest): Promise<RunResult> {
  if (!templatesHtml) {
    throw new Error('__eraser.run before __eraser.setup');
  }

  // Mount order is entities then connections. Connections paint into their own SVG and label
  // layers above every node, so the flat DOM order between the two groups is not paint order.
  const { entities, connections } = request;
  const all: ResolvedElement[] = [...entities, ...connections];

  // Tinted wash masters gate the fill the way fonts gate measurement: nothing mounts until
  // every distinct pigment pair has its recolored master registered and washSym stamped. The
  // returned defs block carries one <symbol> per pair; elements reference them via <use>.
  const washDefs = await prepareWashMasters(washMaster, all);
  const fill = createFillEngine({ templates: templatesHtml, icons: request.icons });
  const { scene, mounted } = mountScene(all, fill, request.theme ?? all[0]?.theme ?? 'light');

  if (washDefs !== '') {
    scene.insertAdjacentHTML('afterbegin', washDefs);
  }
  await document.fonts.ready;
  const intrinsics = measureIntrinsics(mounted);
  const resolvedSizes = resolveTextSizedElements(entities, mounted);
  let measures = measureScene(mounted, intrinsics);
  let finalExternalText = externalTextOf(measures);
  const entityPorts = portsOf(measures);
  let endpointLabels = endpointLabelsOf(measures);
  const provisional = deferConstrainedConnectionLabels(connections, mounted, finalExternalText);
  let layout = routeScene(
    entities,
    connections,
    resolvedSizes,
    provisional.externalText,
    request.repair,
    entityPorts,
    endpointLabels,
  );

  if (provisional.deferred) {
    constrainConnectionLabels(connections, mounted, layout);
    measures = measureScene(mounted, intrinsics);
    finalExternalText = externalTextOf(measures);
    endpointLabels = endpointLabelsOf(measures);
    layout = routeScene(
      entities,
      connections,
      resolvedSizes,
      finalExternalText,
      request.repair,
      portsOf(measures),
      endpointLabels,
    );
  }

  // A changed final route can change its longest run. Stabilize that cap without an unbounded
  // layout loop; in practice the provisional pass above usually makes the first result final.
  for (let pass = 0; pass < 2; pass += 1) {
    if (!constrainConnectionLabels(connections, mounted, layout)) {
      break;
    }

    measures = measureScene(mounted, intrinsics);
    finalExternalText = externalTextOf(measures);
    endpointLabels = endpointLabelsOf(measures);
    layout = routeScene(
      entities,
      connections,
      resolvedSizes,
      finalExternalText,
      request.repair,
      portsOf(measures),
      endpointLabels,
    );
  }
  applyLayout(scene, mounted, layout, containmentZIndex(all), measures);
  drawSwimlaneLines(entities, mounted, measures, layout);
  attachContainerContent(all, measures, layout);

  return { measures, layout };
}

/** The dashed lines between a pool's lanes, and the solid line after each pool's and lane's name. */
function drawSwimlaneLines(
  entities: ResolvedEntity[],
  mounted: MountedElement[],
  measures: ElementMeasure[],
  layout: SceneLayout,
): void {
  const titles = new Map(measures.map(({ id, parts }) => [id, parts['title']?.[0]]));
  const boxes = entities.flatMap((entity): SwimlaneBox[] => {
    const box = layout.boxes[entity.id];
    if (!box || (entity.tag !== 'Pool' && entity.tag !== 'Lane')) {
      return [];
    }
    const orientation = entity.props['orientation'] === 'vertical' ? 'vertical' : 'horizontal';
    const title = entity.props['title'] as
      { width?: string; text?: string; icon?: string } | undefined;
    const drawn = title?.text?.trim() || title?.icon ? titles.get(entity.id) : undefined;
    return [
      {
        ...box,
        id: entity.id,
        tag: entity.tag,
        containerId: entity.containerId ?? null,
        orientation,
        ...(drawn && { headerSize: swimlaneHeaderSize(drawn, orientation, title?.width) }),
      },
    ];
  });
  const dividers = poolLaneDividers(boxes);
  const headerLines = swimlaneHeaderLines(boxes);
  const propsOf = new Map(entities.map(({ id, props }) => [id, props]));
  for (const { id, wrapper } of mounted) {
    const segments = dividers.get(id);
    if (segments) {
      wrapper
        .querySelector('[data-part="lane-dividers"]')
        ?.setAttribute('d', poolLaneDividerPath(segments));
    }
    const line = headerLines.get(id);
    const path = line && wrapper.querySelector('[data-part="header-line"]');
    if (path) {
      path.setAttribute('d', poolLaneDividerPath([line]));
      if (line.borderOf !== id) {
        const { borderColor, color } = propsOf.get(line.borderOf) ?? {};
        path.setAttribute('stroke', String(borderColor ?? color ?? 'var(--er-text)'));
      }
    }
  }
}

/**
 * Paint order from the flat containment relationship (the DOM never nests): each containment
 * level gets two layers — containers behind their members, nested containers above their parent.
 */
function containmentZIndex(elements: ResolvedElement[]): Map<string, number> {
  const byId = new Map(elements.map((element) => [element.id, element]));
  const nestedIds = new Set(
    elements
      .map((element) => element.containerId)
      .filter((id): id is string => typeof id === 'string'),
  );

  const depthOf = (element: ResolvedElement): number => {
    let depth = 0;
    let current = typeof element.containerId === 'string' ? element.containerId : undefined;

    // Cycles are rejected at resolve time; the size guard keeps a hostile payload from spinning.
    while (current !== undefined && depth <= elements.length) {
      depth += 1;
      const parent = byId.get(current)?.containerId;
      current = typeof parent === 'string' ? parent : undefined;
    }

    return depth;
  };

  return new Map(
    elements.map((element) => [
      element.id,
      depthOf(element) * 2 + (isPaintContainer(element, nestedIds) ? 0 : 1),
    ]),
  );
}

function isPaintContainer(element: ResolvedElement, nestedIds: ReadonlySet<string>): boolean {
  return (element as ResolvedEntity).isContainer === true || nestedIds.has(element.id);
}

/** Containers get `content`: the union of their members' final boxes, in scene coordinates. */
function attachContainerContent(
  elements: ResolvedElement[],
  measures: ElementMeasure[],
  layout: SceneLayout,
): void {
  const contentById = new Map<string, MeasuredBox>();

  for (const element of elements) {
    const box = layout.boxes[element.id];

    if (typeof element.containerId !== 'string' || !box) {
      continue;
    }

    const current = contentById.get(element.containerId);

    if (!current) {
      contentById.set(element.containerId, { ...box });
      continue;
    }

    const right = Math.max(current.x + current.width, box.x + box.width);
    const bottom = Math.max(current.y + current.height, box.y + box.height);
    current.x = Math.min(current.x, box.x);
    current.y = Math.min(current.y, box.y);
    current.width = right - current.x;
    current.height = bottom - current.y;
  }

  for (const measure of measures) {
    const content = contentById.get(measure.id);

    if (content) {
      measure.content = content;
    }
  }
}

/**
 * Serialize the scene the last `run` produced. The document shell is the caller's job. Both
 * stylesheets are this bundle's own: `#eraser-fonts` from `registerFonts`, `#eraser-styles` from
 * `setup` — a page that never registered fonts serializes with the styles alone.
 */
function serialize(): SerializedScene {
  const scene = document.getElementById('eraser-scene');

  if (!scene) {
    throw new Error('__eraser.serialize before __eraser.run');
  }

  const css = [FONTS_STYLE_ID, 'eraser-styles']
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join('');

  return { scene: scene.outerHTML, css };
}

const api = { setup, registerFonts, run, serialize };

export type EraserBrowserApi = typeof api;

declare global {
  interface Window {
    __eraser: EraserBrowserApi;
  }
}

window.__eraser = api;
