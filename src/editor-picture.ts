import { invoke } from "@tauri-apps/api/core";
import { staticSvg } from "./editor-svg";
import { t } from "./text";

export const raster = /\.(?:png|jpe?g|gif|webp)$/i;
export const vector = /\.svg$/i;

export interface PictureBudget { bytes: number; pixels: number }

function dataUrl(bytes: Uint8Array<ArrayBuffer>, type: string) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([bytes], { type }));
  });
}

export async function picture(worktreeId: string, path: string, signal: AbortSignal, budget?: PictureBudget, source?: string) {
  let pixels: number, bytes: Uint8Array<ArrayBuffer>;
  if (source !== undefined) {
    pixels = 0;
    bytes = new TextEncoder().encode(source);
  } else {
    // Native checks the raster format and dimensions before the webview decodes.
    // The first four bytes account for all frames, or zero for untrusted SVG.
    const result = await invoke<ArrayBuffer>("editor_image", { worktreeId, path });
    signal.throwIfAborted();
    pixels = new DataView(result).getUint32(0, true);
    bytes = new Uint8Array(result, 4);
  }
  const size = bytes.length;
  let type: string;
  if (vector.test(path)) {
    const safe = staticSvg(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    pixels = safe.pixels;
    bytes = safe.bytes;
    type = "image/svg+xml";
  } else {
    if (!pixels || !raster.test(path)) throw new Error();
    type = "image/" + path.slice(path.lastIndexOf(".") + 1).toLowerCase().replace(/^jpg$/, "jpeg");
  }
  if (budget && ((budget.bytes -= size) < 0 || (budget.pixels -= pixels) < 0)) throw new Error();
  const url = await dataUrl(bytes, type);
  signal.throwIfAborted();
  const image = new Image();
  image.decoding = "async";
  image.draggable = false;
  image.src = url;
  await image.decode();
  signal.throwIfAborted();
  return { image, size };
}

export function showPicture(parent: HTMLElement, path: string, { image, size }: Awaited<ReturnType<typeof picture>>, actual: boolean,
  resize: (actual: boolean) => void) {
  const bar = document.createElement("div");
  bar.className = "editor-picture-bar";
  const info = document.createElement("span");
  const format = new Intl.NumberFormat(document.documentElement.lang);
  info.textContent = t.editorImageSize(image.naturalWidth, image.naturalHeight, format.format(size));
  info.dataset.imageSize = String(size);
  info.setAttribute("role", "status");
  const frame = document.createElement("div");
  frame.className = "editor-picture-frame";
  frame.tabIndex = 0;
  frame.setAttribute("role", "region");
  frame.setAttribute("aria-label", path);
  image.alt = path;
  frame.append(image);
  const select = (full: boolean) => {
    frame.classList.toggle("actual", full);
    fit.setAttribute("aria-pressed", String(!full));
    original.setAttribute("aria-pressed", String(full));
    resize(full);
  };
  const button = (key: "editorImageFit" | "editorImageActual", full: boolean) => {
    const control = document.createElement("button");
    control.type = "button";
    control.dataset.t = key;
    control.textContent = t[key];
    control.addEventListener("click", () => select(full));
    return control;
  };
  const fit = button("editorImageFit", false), original = button("editorImageActual", true);
  bar.append(info, fit, original);
  select(actual);
  parent.replaceChildren(bar, frame);
}
