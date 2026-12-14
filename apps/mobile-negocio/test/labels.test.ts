import { describe, expect, it } from "vitest";
import { barcodeSvg, labelsHtml, qrSvg } from "../src/services/labels";

describe("mobile printable product labels", () => {
  it("creates scan-ready Code 128 and QR SVGs from an SKU", () => {
    expect(barcodeSvg("ABC-123")).toContain("<svg");
    expect(barcodeSvg("ABC-123")).toContain("<rect");
    expect(qrSvg("ABC-123")).toContain("<path");
  });

  it("escapes product text and includes the chosen price and QR", () => {
    const html = labelsHtml(
      [{ id: "p1", nombre: "Globos <premium>", sku: "GL-1", precio: "15.5", cantidad: 2 }],
      { size: "mediana", includePrice: true, includeQr: true },
    );
    expect(html).toContain("width:55mm");
    expect(html).toContain("Globos &lt;premium&gt;");
    expect(html).toContain("$15.50");
    expect(html.match(/class="label"/g)).toHaveLength(2);
    expect(html).toContain('shape-rendering="crispEdges"');
  });

  it("can omit price and QR", () => {
    const html = labelsHtml(
      [{ id: "p1", nombre: "Producto", sku: "A-1", precio: "10", cantidad: 1 }],
      { size: "chica", includePrice: false, includeQr: false },
    );
    expect(html).toContain("width:40mm");
    expect(html).not.toContain("<strong>");
    expect(html).not.toContain("shape-rendering:crispEdges");
  });
});
