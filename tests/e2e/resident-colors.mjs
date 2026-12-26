import assert from "node:assert/strict";
import { open } from "./harness.mjs";

const names = Array.from({ length: 24 }, (_, index) => `Grove ${index + 1}`);
const parts = {
  redCoat: [506, 370], face: [515, 354], redBoot: [510, 398],
  goldCoat: [786, 365], blueCoat: [1057, 532], greenCoat: [1166, 532],
};

async function residentPixels(page, png) {
  return page.evaluate(async ({ encoded, parts }) => {
    const canvas = document.createElement("canvas");
    const ink = canvas.getContext("2d");
    const png = Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
    const picture = await createImageBitmap(new Blob([png], { type: "image/png" }));
    canvas.width = picture.width;
    canvas.height = picture.height;
    ink.drawImage(picture, 0, 0);
    picture.close();
    return Object.fromEntries(Object.entries(parts).map(([name, [x, y]]) => {
      const pixels = ink.getImageData(x - 1, y - 1, 3, 3).data;
      const color = [0, 0, 0];
      for (let index = 0; index < pixels.length; index += 4) {
        for (let channel = 0; channel < 3; channel++) color[channel] += pixels[index + channel] / 9;
      }
      return [name, color];
    }));
  }, { encoded: png.toString("base64"), parts });
}

const brightness = ([red, green, blue]) => 0.2126 * red + 0.7152 * green + 0.0722 * blue;
const saturation = (color) => 1 - Math.min(...color) / Math.max(...color);

export async function residentNightColors() {
  for (const hour of [0, 18]) {
    const { page, shot, wait, ok, see } = await open({ names, locale: "en-US", timezoneId: "UTC", reducedMotion: "reduce",
      forestTime: new Date(Date.UTC(2026, 11, 26, hour)) });
    await wait(0, "permission");
    await ok("the red resident raises a hand", async () => (await see(0)).mark, "Needs approval");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    // Sample flat areas of the still coats, face and boot at the standard 1280×840 viewport.
    const { redCoat, face, redBoot, goldCoat, blueCoat, greenCoat } =
      await residentPixels(page, await shot(`resident-colors-${hour === 0 ? "night" : "evening"}`));
    const bootRatio = brightness(redBoot) / brightness(redCoat);
    assert(bootRatio < 0.88, `${hour}: boot/coat brightness ${bootRatio}`);
    assert(brightness(face) > brightness(redBoot) * 1.23, `${hour}: the face stands out from the boot`);
    for (const [name, coat, channel, minimum] of [
      ["red", redCoat, 0, 0.5], ["gold", goldCoat, 0, 0.5],
      ["blue", blueCoat, 2, 0.23],
    ]) {
      assert.equal(coat[channel], Math.max(...coat), `${hour}: ${name} coat hue ${coat}`);
      assert(saturation(coat) >= minimum, `${hour}: ${name} coat saturation ${saturation(coat)} from ${coat}`);
    }
    const [red, green, blue] = greenCoat;
    assert(red < Math.min(green, blue) * 0.77, `${hour}: teal coat hue and saturation ${greenCoat}`);
  }
}
