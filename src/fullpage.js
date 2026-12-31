/**
 * Experimental full-page screenshot via scrolling + captureVisibleTab + canvas
 * stitching. There is no CDP Page.captureScreenshot here, so this is a best
 * effort:
 *   - the tab must be visible and focused (captureVisibleTab limitation)
 *   - Chrome rate-limits captureVisibleTab (~2 calls/second), so tall pages are slow
 *   - `position: fixed` / `sticky` elements repeat in the stitched image unless
 *     `hideFixed` is enabled (which temporarily changes page styles)
 *   - content inside cross-origin iframes is whatever Chrome paints
 *   - only PNG output is produced for full-page captures
 *
 * The pure planning/stitching functions are exported for unit tests.
 */

/**
 * Plan which viewport captures are needed for a page of `scrollHeight` CSS px.
 *
 * For each tile we record:
 *   offset        logical top of the tile in the page (CSS px)
 *   scrollTo      actual scrollTop to use (clamped to maxScroll)
 *   sourceTopCss  rows to skip at the top of the captured viewport (CSS px)
 *   sourceHeightCss rows to use from the captured viewport (CSS px)
 *   destTopCss    where the tile goes in the final image (CSS px)
 *
 * When the last tile would scroll past the bottom, we clamp the scroll and crop
 * the bottom part of the viewport instead, so the final image has exactly
 * `scrollHeight` rows.
 */
export function planCaptures({ scrollHeight, viewportHeight }) {
  if (!Number.isFinite(scrollHeight) || scrollHeight <= 0) throw new RangeError('scrollHeight must be > 0');
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) throw new RangeError('viewportHeight must be > 0');

  const maxScroll = Math.max(0, scrollHeight - viewportHeight);
  const plan = [];
  let offset = 0;
  while (offset < scrollHeight) {
    const scrollTo = Math.min(offset, maxScroll);
    const sourceTopCss = Math.max(0, offset - scrollTo);
    const sourceHeightCss = Math.min(viewportHeight, scrollHeight - offset);
    plan.push({
      offset,
      scrollTo,
      sourceTopCss,
      sourceHeightCss,
      destTopCss: offset,
    });
    if (sourceHeightCss <= 0) break;
    offset += viewportHeight;
  }
  return plan;
}

/** Resolve where a capture comes from when the page is shorter than the viewport. */
export function fullPagePlan({ scrollHeight, viewportHeight, maxTiles = 50 }) {
  const plan = planCaptures({ scrollHeight, viewportHeight });
  if (plan.length > maxTiles) {
    throw new RangeError(`full-page screenshot needs ${plan.length} tiles (max ${maxTiles}); pass fullPage: false or a bigger maxTiles`);
  }
  return plan;
}

/**
 * Default canvas factory: OffscreenCanvas when available (extension pages and
 * workers), otherwise a DOM canvas. Returns { canvas, ctx, toDataURL }.
 */
export function defaultCanvasFactory(width, height) {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    return {
      canvas,
      ctx,
      toDataURL: async (type = 'image/png') => {
        const blob = await canvas.convertToBlob({ type });
        return await blobToDataUrl(blob);
      },
    };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    return { canvas, ctx, toDataURL: async (type = 'image/png') => canvas.toDataURL(type) };
  }
  throw new Error('No canvas implementation available; pass options.canvasFactory (full-page screenshots need an extension page, not a service worker)');
}

/**
 * Stitch captured viewport images into one tall image.
 *
 * @param {Array<{width:number,height:number}>} images decoded drawables (ImageBitmap / HTMLImageElement)
 * @param {ReturnType<typeof planCaptures>} plan
 * @param {{ viewportHeightCss: number, scrollHeightCss: number, canvasFactory?: Function, imageType?: string }} options
 * @returns {Promise<{dataUrl: string, width: number, height: number, tiles: number}>}
 */
export async function stitchCaptures(images, plan, options) {
  const { viewportHeightCss, scrollHeightCss, imageType = 'image/png' } = options;
  const factory = options.canvasFactory ?? defaultCanvasFactory;
  if (!images.length) throw new Error('No captures to stitch');
  const first = images[0];
  if (!first.width || !first.height) throw new Error('Captured image has no dimensions');
  // Device pixel ratio = image height / CSS viewport height (usually 1 or 2).
  const scale = first.height / viewportHeightCss;
  const width = first.width;
  const height = Math.max(1, Math.ceil(scrollHeightCss * scale));

  const { canvas, ctx, toDataURL } = factory(width, height);
  // Fill transparent background so partially painted regions are not garbage.
  ctx.clearRect?.(0, 0, width, height);

  for (let i = 0; i < plan.length; i++) {
    const tile = plan[i];
    const image = images[i];
    if (!image) throw new Error(`Missing capture for tile ${i}`);
    const sy = Math.round(tile.sourceTopCss * scale);
    const sh = Math.min(image.height - sy, Math.round(tile.sourceHeightCss * scale));
    const dy = Math.round(tile.destTopCss * scale);
    if (sh <= 0) continue;
    ctx.drawImage(image, 0, sy, image.width, sh, 0, dy, width, sh);
  }
  const dataUrl = await toDataURL(imageType);
  return { dataUrl, width, height, tiles: plan.length };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
    reader.readAsDataURL(blob);
  });
}

/** Decode a data URL into an ImageBitmap (browser contexts). */
export async function decodeDataUrl(dataUrl) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  if (typeof createImageBitmap !== 'function') {
    throw new Error('createImageBitmap is unavailable in this context');
  }
  return createImageBitmap(blob);
}
