import { getAppSettings, setAppSettings } from '../env.js';
import { CATALOG } from './localModels.js';

/**
 * Settings › AI models › Uncensored models only (off by default).
 *
 * When it is on, YakkBot uses only uncensored models: Auto picks only from them, the backup model and
 * the picture helper must be one, a bot set to another model says so instead of answering, and the
 * model lists show only them. A bot's own setting is never changed.
 *
 * A model counts as uncensored when:
 *   - it is one of the Uncensored models on the download list (the "abliterated" ones), or
 *   - its name says so: abliterated, uncensored, heretic, unfiltered or unrestricted, or
 *   - it was marked as uncensored in Settings (any model, on this device or in the cloud).
 * A mark can also say a model is not uncensored, which wins over its name.
 */

const NAME = /abliterat|uncensor|heretic|unfiltered|unrestricted/i;

/** The key a mark is kept under: a downloaded model by its file name, anything else as provider:model. */
export const markKey = (provider: string, model: string) => (provider === 'phone' ? model : `${provider}:${model}`);

export function uncensoredMarks(): Record<string, boolean> {
  const m = getAppSettings().uncensoredMarks;
  return m && typeof m === 'object' ? (m as Record<string, boolean>) : {};
}

export const uncensoredOnly = () => getAppSettings().uncensoredOnly === true;

/** Whether this model counts as uncensored (see above). */
export function isUncensored(provider: string, model: string | null | undefined): boolean {
  if (!model) return false;
  const mark = uncensoredMarks()[markKey(provider, model)];
  if (typeof mark === 'boolean') return mark;
  if (provider === 'phone' && CATALOG.some((c) => c.file === model && c.tag === 'Uncensored')) return true;
  return NAME.test(model);
}

/** Whether YakkBot may use this model now: always, unless Uncensored models only is on. */
export const allowedNow = (provider: string, model: string | null | undefined) => !uncensoredOnly() || isUncensored(provider, model);

export function setUncensored(patch: { only?: unknown; mark?: { provider?: unknown; model?: unknown; uncensored?: unknown } }) {
  const next: { uncensoredOnly?: boolean; uncensoredMarks?: Record<string, boolean> } = {};
  if (typeof patch.only === 'boolean') next.uncensoredOnly = patch.only || undefined;
  const mk = patch.mark;
  if (mk && typeof mk.provider === 'string' && typeof mk.model === 'string' && mk.model.trim() && mk.model.length <= 200) {
    const marks = { ...uncensoredMarks() };
    const key = markKey(mk.provider, mk.model.trim());
    // null clears the mark (back to what its name and the download list say).
    if (typeof mk.uncensored === 'boolean') marks[key] = mk.uncensored; else delete marks[key];
    next.uncensoredMarks = Object.keys(marks).length ? marks : undefined;
  }
  setAppSettings(next);
}
