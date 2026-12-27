interface Streak {
  x: number;
  y: number;
  drift: number;
  speed: number;
  length: number;
}

export type Precipitation = "rain" | "snow";
const rasterScale = 0.60;
const flakeInterval = 165;
const rainInterval = 125;
const particleArea = 6600 * rasterScale ** 2;

// Precipitation is painted behind the nameplates without redrawing the forest.
export class ForestRain {
  private sheet?: HTMLCanvasElement;
  private ink?: CanvasRenderingContext2D;
  private drops: Streak[] = [];
  private amount = 0;
  private timer = 0;
  private kind: Precipitation = "rain";

  constructor(private readonly foreground: HTMLElement) {}

  show(kind: Precipitation, amount: number, width: number, height: number) {
    if (!amount) {
      this.stop();
      return;
    }
    if (this.kind !== kind) {
      this.stop();
      this.kind = kind;
      if (this.sheet) this.sheet.id = `forest-${kind}`;
    }
    if (!this.sheet) {
      const sheet = this.sheet = document.createElement("canvas");
      sheet.id = `forest-${kind}`;
      sheet.setAttribute("aria-hidden", "true");
      sheet.hidden = true;
      this.ink = sheet.getContext("2d", { alpha: true }) ?? undefined;
      this.foreground.before(sheet);
      // These don't use Math.random, so the rain never changes a resident's choice of where to go.
      this.drops = Array.from({ length: 96 }, (_, i) => ({
        x: i * 0.618034 % 1, y: i * 0.414214 % 1, drift: 11 + i % 9,
        speed: 117 + i * 71 % 105, length: 7 + i * 13 % 12,
      }));
    }
    if (!this.ink) return;
    this.amount = amount;
    const pixelsWide = Math.max(1, Math.round(width * rasterScale));
    const pixelsHigh = Math.max(1, Math.round(height * rasterScale));
    if (this.sheet.width !== pixelsWide || this.sheet.height !== pixelsHigh) {
      this.sheet.width = pixelsWide;
      this.sheet.height = pixelsHigh;
    }
    if (!this.timer) this.paint();
  }

  stop() {
    if (this.timer) window.clearTimeout(this.timer);
    this.timer = 0;
    if (this.sheet) this.sheet.hidden = true;
  }

  private paint = () => {
    this.timer = 0;
    if (document.hidden || !document.hasFocus()) {
      this.stop();
      return;
    }
    const sheet = this.sheet!;
    const ink = this.ink!;
    const { width, height } = sheet;
    const seconds = performance.now() / 1000;
    ink.clearRect(0, 0, width, height);
    const count = Math.min(this.drops.length, Math.ceil(width * height / particleArea));
    if (this.kind === "snow") {
      ink.fillStyle = `rgba(248, 251, 255, ${0.79 * this.amount})`;
      ink.beginPath();
      for (let i = 0; i < count; i++) {
        const { x, y, drift, speed } = this.drops[i];
        const across = (x * width + seconds * drift * 0.35 * rasterScale) % (width + 16) - 8
          + Math.sin(seconds * 0.82 + i) * 4 * rasterScale;
        const down = (y * height + seconds * speed * 0.12 * rasterScale) % (height + 16) - 8;
        const radius = (0.83 + i % 5 * 0.28) * rasterScale;
        ink.moveTo(across + radius, down);
        ink.arc(across, down, radius, 0, 2 * Math.PI);
      }
      ink.fill();
    } else {
      ink.strokeStyle = `rgba(204, 228, 233, ${0.34 * this.amount})`;
      ink.lineWidth = rasterScale;
      ink.beginPath();
      for (let i = 0; i < count; i++) {
        const { x, y, drift, speed, length } = this.drops[i];
        const fall = length * rasterScale;
        const across = (x * width + seconds * drift * rasterScale) % (width + 16) - 8;
        const down = (y * height + seconds * speed * rasterScale) % (height + 18) - 16;
        ink.moveTo(across, down);
        ink.lineTo(across + fall * drift / speed, down + fall);
      }
      ink.stroke();
    }
    sheet.hidden = false;
    this.timer = window.setTimeout(this.paint, this.kind === "snow" ? flakeInterval : rainInterval);
  };
}
