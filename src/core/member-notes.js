const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const MEMBER_NOTE_MAX = 200;
const MEMBER_NOTES_MAX = 2000;

/** 备注表归一化：值去空白并截断，丢空值，条目数设上限（防止备注表无限膨胀）。 */
export function clampMemberNotes(value) {
  if (!isPlainObject(value)) return {};
  const out = {};
  let count = 0;
  for (const [key, note] of Object.entries(value)) {
    if (count >= MEMBER_NOTES_MAX) break;
    const text = String(note ?? '').trim();
    if (!text) continue;
    out[String(key)] = text.slice(0, MEMBER_NOTE_MAX);
    count += 1;
  }
  return out;
}
