interface Streak {
  x: number;
  y: number;
  drift: number;
  speed: number;
  length: number;
}

const rasterScale = 0.75;
const rainInterval = 125;

// The falling rain has its own canvas behind the nameplates. A rain frame never redraws the forest.
export class ForestRain {
  private sheet?: HTMLCanvasElement;
  private ink?: CanvasRenderingContext2D;
  private drops: Streak[] = [];
  private amount = 0;
  private timer = 0;

  constructor(private readonly foreground: HTMLElement) {}

  show(amount: number, width: number, height: number) {
    if (!amount) {
      this.stop();
      return;
    }
    if (!this.sheet) {
      const sheet = this.sheet = document.createElement("canvas");
      sheet.id = "forest-rain";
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
    ink.strokeStyle = `rgba(204, 228, 233, ${0.34 * this.amount})`;
    ink.lineWidth = rasterScale;
    ink.beginPath();
    const count = Math.min(this.drops.length, Math.ceil(width * height / 3700));
    for (let i = 0; i < count; i++) {
      const { x, y, drift, speed, length } = this.drops[i];
      const fall = length * rasterScale;
      const across = (x * width + seconds * drift * rasterScale) % (width + 16) - 8;
      const down = (y * height + seconds * speed * rasterScale) % (height + 18) - 16;
      ink.moveTo(across, down);
      ink.lineTo(across + fall * drift / speed, down + fall);
    }
    ink.stroke();
    sheet.hidden = false;
    this.timer = window.setTimeout(this.paint, rainInterval);
  };
}
