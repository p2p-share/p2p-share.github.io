export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}[character]!));

export function markdownHtml(source: string) {
  return source.split(/\r?\n/).map((line) => {
    const safe = escapeHtml(line)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*]+)\*/g, "<em>$1</em>");
    const heading = safe.match(/^(#{1,6})\s+(.+)/);
    if (heading) return `<h${heading[1].length}>${heading[2]}</h${heading[1].length}>`;
    if (/^[-*]\s+/.test(safe)) return `<li>${safe.slice(2)}</li>`;
    return safe ? `<p>${safe}</p>` : "<br>";
  }).join("");
}

export function removeUnsafeMarkupAttributes(root: ParentNode) {
  root.querySelectorAll("*").forEach((element) => {
    for (const attribute of [...element.attributes]) {
      if (/^on/i.test(attribute.name) || /^(?:javascript|data):/i.test(attribute.value.trim())) {
        element.removeAttribute(attribute.name);
      }
    }
  });
}

export function sanitizeSvg(source: string) {
  const documentNode = new DOMParser().parseFromString(source, "image/svg+xml");
  documentNode.querySelectorAll("script").forEach((script) => script.remove());
  removeUnsafeMarkupAttributes(documentNode);
  return documentNode.documentElement?.outerHTML || "";
}

export function isPreviewMessage(event: MessageEvent, expectedWindow: Window | null) {
  return event.source === expectedWindow && event.data?.source === "p2p-preview";
}
