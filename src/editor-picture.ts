import { invoke } from "@tauri-apps/api/core";
import { staticSvg, svgByteLimit } from "./editor-svg";
import { t } from "./text";

export const raster = /\.(?:png|jpe?g|gif|webp)$/i;
export const vector = /\.svg$/i;

export interface PictureBudget { bytes: number; pixels: number }

function dataUrl(bytes: Uint8Array<ArrayBuffer>, type: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const cancel = () => reader.abort();
    signal.addEventListener("abort", cancel, { once: true });
    reader.onloadend = () => signal.removeEventListener("abort", cancel);
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => reject(signal.reason);
    reader.readAsDataURL(new Blob([bytes], { type }));
  });
}

export async function picture(worktreeId: string, path: string, signal: AbortSignal, budget?: PictureBudget, source?: string) {
  signal.throwIfAborted();
  let pixels: number, bytes: Uint8Array<ArrayBuffer>;
  let size: number;
  if (source !== undefined) {
    if (source.length > svgByteLimit) throw { code: "fileTooLarge" };
    pixels = 0;
    bytes = new TextEncoder().encode(source);
    size = bytes.length;
  } else {
    // Native checks the raster format and dimensions before the webview decodes.
    // The response includes the cost of all frames and the original file size.
    const result = await invoke<ArrayBuffer>("editor_image", { worktreeId, path });
    signal.throwIfAborted();
    const metadata = new DataView(result);
    pixels = metadata.getUint32(0, true);
    size = metadata.getUint32(4, true);
    bytes = new Uint8Array(result, 8);
  }
  if (budget && (budget.bytes -= size) < 0) throw new Error();
  let type: string;
  if (vector.test(path)) {
    if (size > svgByteLimit) throw { code: "fileTooLarge" };
    const safe = staticSvg(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    pixels = safe.pixels;
    bytes = safe.bytes;
    type = "image/svg+xml";
  } else {
    if (!pixels || !raster.test(path)) throw new Error();
    type = "image/" + path.slice(path.lastIndexOf(".") + 1).toLowerCase().replace(/^jpg$/, "jpeg");
  }
  if (budget && (budget.pixels -= pixels) < 0) throw new Error();
  const url = await dataUrl(bytes, type, signal);
  signal.throwIfAborted();
  const image = new Image();
  image.decoding = "async";
  image.draggable = false;
  // Clearing src cancels a pending decode and stops an animated image on detach.
  signal.addEventListener("abort", () => image.removeAttribute("src"), { once: true });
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
  const button = (key: "editorImageFit" | "editorImageActual", label: string, full: boolean) => {
    const control = document.createElement("button");
    control.type = "button";
    control.dataset.t = key;
    control.textContent = label;
    control.addEventListener("click", () => select(full));
    return control;
  };
  const fit = button("editorImageFit", t.editorImageFit, false);
  const original = button("editorImageActual", t.editorImageActual, true);
  bar.append(info, fit, original);
  select(actual);
  parent.replaceChildren(bar, frame);
  labelPicture(parent);
}

export function labelPicture(parent: HTMLElement) {
  const info = parent.querySelector<HTMLElement>("[data-image-size]");
  const image = parent.querySelector("img");
  if (!info || !image) return;
  const size = new Intl.NumberFormat(document.documentElement.lang).format(Number(info.dataset.imageSize));
  info.textContent = t.editorImageSize(image.naturalWidth, image.naturalHeight, size);
}
