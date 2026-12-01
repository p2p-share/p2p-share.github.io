import { describe, expect, it } from "vitest";
import { escapeHtml, isPreviewMessage, markdownHtml, removeUnsafeMarkupAttributes, sanitizeSvg } from "../src/lib/preview";

describe("local preview sanitization", () => {
  it("escapes markup and event-handler payloads before rendering Markdown", () => {
    const rendered = markdownHtml('<img src="x" onerror="alert(1)">\n<script>alert(2)</script>');

    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("<script");
    expect(rendered).toContain("&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;");
    expect(rendered).toContain("&lt;script&gt;alert(2)&lt;/script&gt;");
  });

  it("keeps supported inline Markdown formatting after escaping", () => {
    expect(markdownHtml("# Heading\n**bold** and *emphasis* and `code`"))
      .toBe("<h1>Heading</h1><p><strong>bold</strong> and <em>emphasis</em> and <code>code</code></p>");
    expect(escapeHtml("&<>\"'"))
      .toBe("&amp;&lt;&gt;&quot;&#39;");
  });

  it("removes scripts, event handlers, and javascript URLs from SVG previews", () => {
    const sanitized = sanitizeSvg('<svg><script>alert(1)</script><a href="javascript:alert(2)" onclick="alert(3)"><text>safe</text></a></svg>');

    expect(sanitized).not.toContain("<script");
    expect(sanitized).not.toContain("onclick");
    expect(sanitized).not.toContain("javascript:");
    expect(sanitized).toContain("safe");
  });

  it("removes unsafe attributes from parsed HTML preview documents", () => {
    const documentNode = new DOMParser().parseFromString('<div onclick="alert(1)"><a href="javascript:alert(2)">safe</a></div>', "text/html");
    removeUnsafeMarkupAttributes(documentNode);

    expect(documentNode.body.innerHTML).toBe("<div><a>safe</a></div>");
  });

  it("accepts preview messages only from the expected iframe window", () => {
    const expectedWindow = {} as Window;
    const accepted = new MessageEvent("message", { source: expectedWindow, data: { source: "p2p-preview", type: "log" } });
    const wrongSource = new MessageEvent("message", { source: {} as Window, data: { source: "p2p-preview", type: "log" } });
    const wrongType = new MessageEvent("message", { source: expectedWindow, data: { source: "other", type: "log" } });

    expect(isPreviewMessage(accepted, expectedWindow)).toBe(true);
    expect(isPreviewMessage(wrongSource, expectedWindow)).toBe(false);
    expect(isPreviewMessage(wrongType, expectedWindow)).toBe(false);
  });
});
