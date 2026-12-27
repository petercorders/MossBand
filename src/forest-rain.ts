interface Streak {
  x: number;
  y: number;
  drift: number;
  speed: number;
  length: number;
}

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
      this.drops = Array.from({ length: 128 }, (_, i) => ({
        x: i * 0.618034 % 1, y: i * 0.414214 % 1, drift: 11 + i % 9,
        speed: 117 + i * 71 % 105, length: 7 + i * 13 % 12,
      }));
    }
    if (!this.ink) return;
    this.amount = amount;
    if (this.sheet.width !== width || this.sheet.height !== height) {
      this.sheet.width = width;
      this.sheet.height = height;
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
    ink.lineWidth = 1;
    ink.beginPath();
    const count = Math.min(this.drops.length, Math.ceil(width * height / 5200));
    for (let i = 0; i < count; i++) {
      const { x, y, drift, speed, length } = this.drops[i];
      const across = (x * width + seconds * drift) % (width + 20) - 10;
      const down = (y * height + seconds * speed) % (height + 22) - 20;
      ink.moveTo(across, down);
      ink.lineTo(across + length * drift / speed, down + length);
    }
    ink.stroke();
    sheet.hidden = false;
    this.timer = window.setTimeout(this.paint, 100);
  };
}
