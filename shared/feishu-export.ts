export const FEISHU_CHUNK_BYTES = 512 * 1024;

export function exportBasename(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 180
    && !/^[. ]|[. ]$|[<>:"/\\|?*\u0000-\u001f\u007f]/.test(value)
    && !/^(?:con|prn|aux|nul|com[\d\u00b9\u00b2\u00b3]|lpt[\d\u00b9\u00b2\u00b3])(?:\.|$)/i.test(value);
}
