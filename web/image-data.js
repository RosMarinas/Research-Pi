import { readImageDimensions } from "./image-dimensions.js";
const images = new WeakMap();

function revokeUrl(record) {
  if (!record?.url) return;
  URL.revokeObjectURL(record.url);
  record.url = null;
}

function release(img) {
  revokeUrl(images.get(img));
  images.delete(img);
}

export function setImageData(img, data, mime) {
  let bytes;
  try {
    if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(data);
    else {
      const binary = atob(data);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    }
  } catch {
    return false;
  }
  release(img);
  const blob = new Blob([bytes], { type: mime });
  const dimensions = readImageDimensions(bytes, mime);
  if (dimensions?.width > 0 && dimensions?.height > 0) {
    img.width = dimensions.width;
    img.height = dimensions.height;
    img.style.aspectRatio = `${dimensions.width} / ${dimensions.height}`;
  }
  const record = { blob, url: URL.createObjectURL(blob) };
  images.set(img, record);
  img.onload = () => revokeUrl(record);
  img.onerror = () => release(img);
  img.src = record.url;
  return true;
}

/** Return the original decoded image payload while its owning DOM node is alive. */
export function imageBlob(img) {
  return images.get(img)?.blob ?? null;
}

export function releaseImages(node) {
  if (node.matches?.("img")) release(node);
  node.querySelectorAll?.('img[src^="blob:"]').forEach(release);
}
