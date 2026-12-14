import JsBarcode from "jsbarcode";
import QRCode from "qrcode";

type BarcodeEncoding = { data: string; text: string };
type BarcodeEncoder = new (
  value: string,
  options: Record<string, unknown>,
) => {
  encode: () => BarcodeEncoding;
};

const barcodeLib = JsBarcode as unknown as {
  getModule: (name: string) => BarcodeEncoder;
};

export interface LabelItem {
  id: string;
  nombre: string;
  sku: string;
  precio: string;
  cantidad: number;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    const chars: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return chars[char] ?? char;
  });
}

export function barcodeSvg(value: string): string {
  if (Array.from(value).some((char) => (char.codePointAt(0) ?? 0) > 127))
    throw new Error("El SKU contiene caracteres no compatibles con Code 128.");
  const Encoder = barcodeLib.getModule("CODE128");
  const binary = new Encoder(value, {}).encode().data;
  const barWidth = 1.5;
  const height = 32;
  const bars: string[] = [];
  for (let i = 0; i < binary.length; i++) {
    if (binary[i] === "1")
      bars.push(`<rect x="${i * barWidth}" y="0" width="${barWidth}" height="${height}"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Código ${escapeHtml(value)}" viewBox="0 0 ${binary.length * barWidth} ${height}" width="100%" height="32"><g fill="#000">${bars.join("")}</g></svg>`;
}

export function qrSvg(value: string): string {
  const qr = QRCode.create(value, { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const squares: string[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) squares.push(`M${x} ${y}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="48" height="48" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${squares.join("")}" fill="#000"/></svg>`;
}

export function labelsHtml(
  items: LabelItem[],
  options: { size: "chica" | "mediana"; includePrice: boolean; includeQr: boolean },
): string {
  const width = options.size === "chica" ? "40mm" : "55mm";
  const labels = items.flatMap((item) =>
    Array.from({ length: Math.min(500, Math.max(0, item.cantidad)) }, () => {
      const barcode = barcodeSvg(item.sku);
      const qr = options.includeQr ? qrSvg(item.sku) : "";
      const price = options.includePrice
        ? `<strong>$${Number(item.precio).toFixed(2)}</strong>`
        : "";
      return `<article class="label"><span class="name">${escapeHtml(item.nombre)}</span>${barcode}<span class="sku">${escapeHtml(item.sku)}</span>${qr}${price}</article>`;
    }),
  );
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
    @page{margin:4mm}*{box-sizing:border-box}body{font-family:Arial,sans-serif;margin:0;color:#111}
    main{display:flex;flex-wrap:wrap;align-items:flex-start;gap:2mm}.label{width:${width};min-height:25mm;border:.25mm solid #bbb;padding:2mm;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1mm;text-align:center;break-inside:avoid;overflow:hidden}
    .name{font-size:9pt;line-height:1.1;max-height:2.2em;overflow:hidden}.sku{font-size:7pt;letter-spacing:.2mm}strong{font-size:11pt}
    @media print{main{gap:1mm}.label{border-color:#ddd}}
  </style></head><body><main>${labels.join("")}</main></body></html>`;
}
