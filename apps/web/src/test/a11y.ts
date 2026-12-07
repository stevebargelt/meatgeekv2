/**
 * A field's accessible description as a screen reader reads it: the text of
 * each element its `aria-describedby` names, joined by spaces. Fails when an id
 * names no element, so a field never points at a missing description.
 */
export function accessibleDescription(field: HTMLElement): string {
  const ids = field.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];
  return ids
    .map(id => {
      const element = field.ownerDocument.getElementById(id);
      if (!element) throw new Error(`aria-describedby names a missing element: #${id}`);
      return element.textContent ?? '';
    })
    .join(' ');
}
