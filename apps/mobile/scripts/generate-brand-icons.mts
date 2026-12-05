// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot asset generator; synchronous Node APIs keep it small.
// Draws the placeholder Padcode icons: the "P" monogram the web app uses, on a solid square.
// Run `node scripts/generate-brand-icons.mts` in apps/mobile after changing a color or size.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

type Rgb = readonly [number, number, number];

const ASSETS = NodePath.resolve(import.meta.dirname, "../assets");
const WHITE: Rgb = [255, 255, 255];

// The monogram from apps/web/src/components/T3Wordmark.tsx, in its 40.5 x 57 viewBox:
// M0 0H24A16.5 16.5 0 0 1 24 33H13V57H0Z minus M13 11V22H23A5.5 5.5 0 0 0 23 11Z.
const MARK_WIDTH = 40.5;
const MARK_HEIGHT = 57;

function insideMark(x: number, y: number): boolean {
  const outer =
    (x >= 0 && x <= 13 && y >= 0 && y <= 57) ||
    (x >= 0 && x <= 24 && y >= 0 && y <= 33) ||
    (x >= 24 && (x - 24) ** 2 + (y - 16.5) ** 2 <= 16.5 ** 2);
  const hole =
    (x >= 13 && x <= 23 && y >= 11 && y <= 22) ||
    (x >= 23 && (x - 23) ** 2 + (y - 16.5) ** 2 <= 5.5 ** 2);
  return outer && !hole;
}

/**
 * A square image with the mark centered at `markHeight` pixels tall. `background` null makes the
 * background transparent (RGBA); a color makes an opaque RGB image, as App Store icons must be.
 */
function drawIcon(size: number, markHeight: number, background: Rgb | null, mark: Rgb): Buffer {
  const scale = MARK_HEIGHT / markHeight;
  const left = (size - MARK_WIDTH / scale) / 2;
  const top = (size - markHeight) / 2;
  const channels = background ? 3 : 4;
  const samples = 4;
  const rows: Buffer[] = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * channels);
    for (let px = 0; px < size; px++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) / samples - left) * scale;
          const y = (py + (sy + 0.5) / samples - top) * scale;
          if (insideMark(x, y)) covered++;
        }
      }
      const alpha = covered / (samples * samples);
      const offset = 1 + px * channels;
      if (background) {
        for (let c = 0; c < 3; c++) {
          row[offset + c] = Math.round(background[c]! * (1 - alpha) + mark[c]! * alpha);
        }
      } else {
        row[offset] = mark[0];
        row[offset + 1] = mark[1];
        row[offset + 2] = mark[2];
        row[offset + 3] = Math.round(alpha * 255);
      }
    }
    rows.push(row);
  }
  return encodePng(size, size, channels === 3 ? 2 : 6, Buffer.concat(rows));
}

function solid(size: number, color: Rgb): Buffer {
  const row = Buffer.alloc(1 + size * 3);
  for (let px = 0; px < size; px++) row.set(color, 1 + px * 3);
  return encodePng(size, size, 2, Buffer.concat(Array.from({ length: size }, () => row)));
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(width: number, height: number, colorType: 2 | 6, scanlines: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(scanlines, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const PRODUCTION: Rgb = [17, 17, 17];
const DEVELOPMENT: Rgb = [52, 127, 248];
const PREVIEW: Rgb = [17, 21, 51];

const files: Record<string, Buffer> = {
  // iOS app icons and the splash image: opaque 1024 squares.
  "brand/padcode-1024.png": drawIcon(1024, 560, PRODUCTION, WHITE),
  "brand/padcode-dev-1024.png": drawIcon(1024, 560, DEVELOPMENT, WHITE),
  "brand/padcode-preview-1024.png": drawIcon(1024, 560, PREVIEW, WHITE),
  // Android adaptive layers keep the mark inside the 66dp safe zone of the 108dp canvas.
  "android-icon-foreground.png": drawIcon(432, 160, null, WHITE),
  "android-icon-mark.png": drawIcon(432, 160, null, WHITE),
  "android-icon-background-dev.png": solid(432, DEVELOPMENT),
  "android-icon-background-nightly.png": solid(432, PREVIEW),
  "android-notification-icon.png": drawIcon(96, 64, null, WHITE),
  // Android 12+ splash: the center two thirds of the canvas stay visible.
  "android-splash-icon-prod.png": drawIcon(1152, 420, PRODUCTION, WHITE),
  "android-splash-icon-dev.png": drawIcon(1152, 420, DEVELOPMENT, WHITE),
  "android-splash-icon-nightly.png": drawIcon(1152, 420, PREVIEW, WHITE),
};

for (const [name, png] of Object.entries(files)) {
  const path = NodePath.join(ASSETS, name);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, png);
  console.log(`wrote ${NodePath.relative(process.cwd(), path)} (${png.length} bytes)`);
}
