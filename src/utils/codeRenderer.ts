/**
 * Converts arbitrary HTML5 + CSS into an XHTML-valid SVG <foreignObject> Data URI
 * so Canvas 2D and MP4 export can render custom HTML/CSS elements faithfully.
 */
export function getCodeElementSvgDataUri(
  html: string,
  css: string,
  widthPx: number,
  heightPx: number
): string {
  const safeW = Math.max(40, Math.round(widthPx));
  const safeH = Math.max(40, Math.round(heightPx));

  let xhtmlBody = html || '';
  let inlineStylesFromHtml = '';
  try {
    const doc = new DOMParser().parseFromString(html || '', 'text/html');
    // DOMParser hoists <style> tags into doc.head; extract all of them so CSS in HTML is preserved
    const styleNodes = Array.from(doc.querySelectorAll('style'));
    inlineStylesFromHtml = styleNodes.map((s) => s.textContent || '').join('\n');
    styleNodes.forEach((s) => s.remove());

    const serialized = new XMLSerializer().serializeToString(doc.body);
    // Strip outer <body ...>...</body> wrapper produced by XMLSerializer
    xhtmlBody = serialized.replace(/^<body[^>]*>/i, '').replace(/<\/body>$/i, '');
  } catch (_) {
    xhtmlBody = html || '';
  }

  const escapedCss = `${inlineStylesFromHtml}\n${css || ''}`.replace(/<\/style>/gi, '');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${safeH}">
  <foreignObject width="100%" height="100%">
    <div xmlns="http://www.w3.org/1999/xhtml" dir="rtl" style="width:100%;height:100%;margin:0;padding:0;box-sizing:border-box;font-family:'YekanBakhFaNum','Vazirmatn',sans-serif;overflow:hidden;display:flex;align-items:center;justify-content:center;">
      <style>
        *, *::before, *::after { box-sizing: border-box; font-family: inherit; }
        ${escapedCss}
      </style>
      <div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;">
        ${xhtmlBody}
      </div>
    </div>
  </foreignObject>
</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
