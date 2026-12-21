/**
 * Prepare a parsed UPDATE payload for Prisma: '' becomes null.
 *
 * Edit forms render optional text inputs as `value={field.value ?? ''}`, so a
 * field the user empties is submitted as ''. Prisma's `update` reads
 * `undefined` as "leave this column alone", which is why the create-side
 * `emptyToUndefined` must not be used on an update: the save would succeed and
 * the old value would stay. null is what clears the column.
 *
 * Keys absent from the payload stay absent, so a caller that omits a field
 * still leaves it untouched.
 *
 * Only pass objects whose ''-accepting fields are nullable columns. A required
 * text field must reject '' in its Zod schema (`.min(1)`), or this writes null
 * into a NOT NULL column. The return type stays `T` for that reason: it does
 * not advertise null on fields the schema keeps from ever being ''.
 */
export function emptyToNull<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = v === '' ? null : v;
  return out as T;
}
