/**
 * Brings the children of a live element in line with a freshly rendered
 * fragment, touching only what differs.
 *
 * While an answer streams it is rendered again several times a second. Throwing
 * the whole subtree away each time cost 133 ms per render for an 18 KB page
 * answer and 56 ms for 7 KB of markdown, measured in headless Chrome on a
 * Raspberry Pi 5 — most of it layout of nodes that had not changed at all. The
 * model only ever appends, so nearly everything before the tail is identical to
 * the previous render: an equal node is kept as it is, an element with the same
 * tag and class is kept and patched inside, and only what really differs is
 * replaced. Measured on the same fixtures: 23–40 ms and 8–9 ms.
 *
 * Keeping the nodes also keeps what the visitor is doing: a focused citation
 * chip and a selection survive because their nodes survive. Text is patched
 * with `replaceData` from the first differing character, so a selection inside
 * the unchanged part of a text node keeps its offsets — assigning `nodeValue`
 * would have moved every range boundary in that node back to 0.
 *
 * `source` is consumed: its nodes are moved into `target` where they are new.
 * Anything that must be on the final nodes (such as `aria-label`) has to be set
 * on `source` *before* patching, otherwise the comparison sees a difference on
 * every render and nothing is kept.
 */
export function patchChildren(target, source) {
  const incoming = [...source.childNodes];
  let current = target.firstChild;
  for (let i = 0; i < incoming.length; i += 1) {
    const node = incoming[i];
    if (!current) {
      target.append(...incoming.slice(i));
      return;
    }
    const following = current.nextSibling;
    patchNode(current, node);
    current = following;
  }
  while (current) {
    const following = current.nextSibling;
    current.remove();
    current = following;
  }
}

function patchNode(current, node) {
  if (current.isEqualNode(node)) return;
  if (current.nodeType === 3 && node.nodeType === 3) {
    patchText(current, node.nodeValue);
    return;
  }
  if (
    current.nodeType === 1 && node.nodeType === 1
    && current.tagName === node.tagName
    && current.getAttribute('class') === node.getAttribute('class')
  ) {
    syncAttributes(current, node);
    patchChildren(current, node);
    return;
  }
  current.replaceWith(node);
}

function patchText(textNode, value) {
  const old = textNode.nodeValue;
  const limit = Math.min(old.length, value.length);
  let same = 0;
  while (same < limit && old.charCodeAt(same) === value.charCodeAt(same)) same += 1;
  textNode.replaceData(same, old.length - same, value.slice(same));
}

function syncAttributes(current, node) {
  for (const { name } of [...current.attributes]) {
    if (!node.hasAttribute(name)) current.removeAttribute(name);
  }
  for (const { name, value } of [...node.attributes]) {
    if (current.getAttribute(name) !== value) current.setAttribute(name, value);
  }
}
